/**
 * Batch event ingestion core.
 *
 * This module is deliberately free of framework and infrastructure
 * dependencies so the ingestion pipeline can be exercised in isolation
 * (see backend/tests/batch-ingest.test.mjs). The analytics controllers wire
 * it to Redis (batch records) and ClickHouse (event rows).
 *
 * Why it exists:
 *  - Clients on flaky (mobile) networks retry a whole batch when the
 *    response is lost to a timeout. Without a batch identity, the events
 *    that were already stored would be counted again.
 *  - Batches may still be in flight while the project API key is rotated.
 *    The project attribution (pid) is therefore resolved and pinned when
 *    the batch is first accepted, and the batch record is keyed by
 *    project - not by credential - so queued and retried events keep
 *    their original source no matter which key they arrive with.
 */
import { createHmac } from 'crypto'

export const BATCH_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/
export const MAX_EVENTS_PER_BATCH = 100

// How long a completed batch record is kept for deduplication (7 days).
export const BATCH_RECORD_TTL_SECONDS = 7 * 24 * 60 * 60

// How long the "processing" claim on a batch is held. A crashed worker
// releases its claim once this expires so the client retry can proceed.
export const BATCH_PROCESSING_CLAIM_TTL_SECONDS = 60

// Keep in sync with PID_REGEX in common/constants (duplicated here to keep
// this module dependency-free).
const PID_REGEX = /^(?!.*--)[a-zA-Z0-9-]{12}$/

// Keep in sync with the metadata limits in analytics/dto/events.dto.ts.
const MAX_METADATA_KEYS = 100
const MAX_METADATA_VALUE_LENGTH = 2000

// Keep in sync with the performance guard in analytics.controller.ts.
const MAX_PERFORMANCE_VALUE = 1000 * 60 * 5
const PERFORMANCE_FIELDS = [
  'dns',
  'tls',
  'conn',
  'response',
  'render',
  'dom_load',
  'page_load',
  'ttfb',
]

export interface BatchEventItem {
  [key: string]: unknown
}

export interface BatchItemError {
  code: string
  message: string
}

export interface BatchItemResult {
  index: number
  status: 'accepted' | 'failed'
  error?: BatchItemError
}

interface BatchRecordBase {
  version: 1
  pid: string
  batchId: string
  fingerprint: string
  keyId: string | null
}

export interface BatchProcessingRecord extends BatchRecordBase {
  status: 'processing'
  startedAt: string
}

export interface BatchCompletedRecord extends BatchRecordBase {
  status: 'completed'
  createdAt: string
  results: BatchItemResult[]
}

export type BatchRecord = BatchProcessingRecord | BatchCompletedRecord

export interface BatchResponse {
  batchId: string
  pid: string
  deduplicated: boolean
  accepted: number
  failed: number
  results: BatchItemResult[]
}

/**
 * Storage backend for batch records. `setIfAbsent` must be atomic
 * (Redis `SET ... NX EX` semantics) so concurrent deliveries of the same
 * batch cannot both start processing.
 */
export interface BatchStore {
  get(key: string): Promise<string | null | undefined>
  set(key: string, value: string, ttlSeconds: number): Promise<void>
  setIfAbsent(
    key: string,
    value: string,
    ttlSeconds: number,
  ): Promise<boolean>
}

interface RedisLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>
}

/** Adapts an ioredis-compatible client to the BatchStore interface. */
export const createRedisBatchStore = (redis: RedisLike): BatchStore => ({
  get: (key) => redis.get(key),
  set: async (key, value, ttlSeconds) => {
    await redis.set(key, value, 'EX', ttlSeconds)
  },
  setIfAbsent: async (key, value, ttlSeconds) =>
    (await redis.set(key, value, 'EX', ttlSeconds, 'NX')) === 'OK',
})

/** Thrown when the batch envelope itself is malformed (maps to HTTP 400). */
export class BatchValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BatchValidationError'
  }
}

/**
 * Thrown when the batchId is already claimed by a different payload, or is
 * still being processed (maps to HTTP 409).
 */
export class BatchConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BatchConflictError'
  }
}

export const batchStoreKey = (pid: string, batchId: string) =>
  `log_batch:${pid}:${batchId}`

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_, fieldValue) => {
    if (
      !fieldValue ||
      typeof fieldValue !== 'object' ||
      Array.isArray(fieldValue)
    ) {
      return fieldValue
    }
    return Object.fromEntries(
      Object.keys(fieldValue)
        .sort()
        .map((field) => [field, fieldValue[field]]),
    )
  })

/**
 * Content fingerprint of a batch. Retries must send the identical payload;
 * reusing a batchId with different content is a conflict.
 */
export const fingerprintBatch = (
  pid: string,
  batchId: string,
  events: BatchEventItem[],
): string =>
  createHmac('sha256', batchId).update(canonicalJson([pid, events])).digest('hex')

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Validates a single event of the batch. Returns a diagnosable error or
 * null when the event can be ingested. Mirrors the constraints the
 * single-event endpoint enforces via DTO validation.
 */
export const validateBatchEvent = (
  event: unknown,
  batchPid: string,
): BatchItemError | null => {
  if (!isPlainObject(event)) {
    return {
      code: 'invalid_event',
      message: 'Each batch event must be an object',
    }
  }

  const { pid, pg, profileId, meta, perf, unique } = event

  if (pid !== undefined) {
    if (typeof pid !== 'string' || !PID_REGEX.test(pid)) {
      return {
        code: 'invalid_pid',
        message: 'The provided Project ID (pid) is incorrect',
      }
    }
    if (pid !== batchPid) {
      return {
        code: 'pid_mismatch',
        message: `Event pid (${pid}) does not match the batch pid (${batchPid})`,
      }
    }
  }

  if (pg !== undefined && (typeof pg !== 'string' || pg.length > 2048)) {
    return {
      code: 'invalid_page',
      message: 'The page (pg) must be a string of at most 2048 characters',
    }
  }

  if (
    profileId !== undefined &&
    (typeof profileId !== 'string' || profileId.length > 256)
  ) {
    return {
      code: 'invalid_profile_id',
      message: 'The profile ID (profileId) must be a string of at most 256 characters',
    }
  }

  if (unique !== undefined && typeof unique !== 'boolean') {
    return {
      code: 'invalid_unique_flag',
      message: 'The unique flag must be a boolean',
    }
  }

  if (meta !== undefined) {
    if (!isPlainObject(meta)) {
      return {
        code: 'invalid_metadata',
        message: 'Event metadata (meta) must be an object',
      }
    }
    const keys = Object.keys(meta)
    if (keys.length > MAX_METADATA_KEYS) {
      return {
        code: 'invalid_metadata',
        message: `Event metadata cannot contain more than ${MAX_METADATA_KEYS} keys`,
      }
    }
    let totalSize = 0
    for (const key of keys) {
      const value = meta[key]
      if (typeof value !== 'string') {
        return {
          code: 'invalid_metadata',
          message: `Event metadata value for key "${key}" must be a string`,
        }
      }
      totalSize += key.length + (value ? value.length : 0)
      if (totalSize > MAX_METADATA_VALUE_LENGTH) {
        return {
          code: 'invalid_metadata',
          message: `Event metadata cannot exceed ${MAX_METADATA_VALUE_LENGTH} characters in total`,
        }
      }
    }
  }

  if (perf !== undefined) {
    if (!isPlainObject(perf)) {
      return {
        code: 'invalid_performance',
        message: 'Performance timings (perf) must be an object',
      }
    }
    for (const field of PERFORMANCE_FIELDS) {
      const value = perf[field]
      if (
        typeof value !== 'number' ||
        Number.isNaN(value) ||
        value < 0 ||
        value > MAX_PERFORMANCE_VALUE
      ) {
        return {
          code: 'invalid_performance',
          message: `Performance timing "${field}" must be a number between 0 and ${MAX_PERFORMANCE_VALUE}`,
        }
      }
    }
  }

  return null
}

const assertValidEnvelope = (
  pid: unknown,
  batchId: unknown,
  events: unknown,
): asserts events is BatchEventItem[] => {
  if (typeof pid !== 'string' || !PID_REGEX.test(pid)) {
    throw new BatchValidationError('The provided Project ID (pid) is incorrect')
  }
  if (typeof batchId !== 'string' || !BATCH_ID_REGEX.test(batchId)) {
    throw new BatchValidationError(
      'batchId must contain 1-128 letters, numbers, periods, underscores, colons or hyphens',
    )
  }
  if (!Array.isArray(events) || events.length === 0) {
    throw new BatchValidationError('The batch must contain at least one event')
  }
  if (events.length > MAX_EVENTS_PER_BATCH) {
    throw new BatchValidationError(
      `The batch cannot contain more than ${MAX_EVENTS_PER_BATCH} events`,
    )
  }
}

const parseRecord = (raw: string | null | undefined): BatchRecord | null => {
  if (!raw) return null
  try {
    const record = JSON.parse(raw)
    return record && record.version === 1 ? record : null
  } catch {
    return null
  }
}

const toResponse = (
  record: BatchCompletedRecord,
  deduplicated: boolean,
): BatchResponse => {
  const accepted = record.results.filter(
    (result) => result.status === 'accepted',
  ).length
  return {
    batchId: record.batchId,
    pid: record.pid,
    deduplicated,
    accepted,
    failed: record.results.length - accepted,
    results: record.results,
  }
}

export interface ProcessBatchOptions {
  pid: string
  batchId: string
  /** Identity of the API key that presented the batch (diagnostics only). */
  keyId?: string | null
  events: unknown
  store: BatchStore
  /**
   * Persists a single accepted event. Rejections are captured as
   * diagnosable per-item failures instead of failing the whole batch.
   */
  sink: {
    insert(event: BatchEventItem, index: number): Promise<void>
  }
  ttlSeconds?: number
  claimTtlSeconds?: number
  now?: () => string
}

/**
 * Ingests a batch of events exactly once per (pid, batchId).
 *
 * The batch is claimed before any event is stored, so a concurrent retry
 * cannot double-count. A retry that arrives after completion gets the
 * stored per-item result back (`deduplicated: true`) without anything
 * being written again. The project attribution pinned in the batch record
 * is what the response reports, regardless of which credential presented
 * the retry.
 */
export const processBatch = async (
  options: ProcessBatchOptions,
): Promise<BatchResponse> => {
  const {
    pid,
    batchId,
    keyId = null,
    events,
    store,
    sink,
    ttlSeconds = BATCH_RECORD_TTL_SECONDS,
    claimTtlSeconds = BATCH_PROCESSING_CLAIM_TTL_SECONDS,
    now = () => new Date().toISOString(),
  } = options

  assertValidEnvelope(pid, batchId, events)

  const fingerprint = fingerprintBatch(pid, batchId, events)
  const key = batchStoreKey(pid, batchId)

  const claim: BatchProcessingRecord = {
    version: 1,
    status: 'processing',
    pid,
    batchId,
    fingerprint,
    keyId,
    startedAt: now(),
  }

  const claimed = await store.setIfAbsent(
    key,
    JSON.stringify(claim),
    claimTtlSeconds,
  )

  if (!claimed) {
    const existing = parseRecord(await store.get(key))
    if (!existing) {
      // The claim expired between setIfAbsent and get; ask the client to
      // retry rather than risk a double insert.
      throw new BatchConflictError(
        `Batch "${batchId}" is being processed, retry the request`,
      )
    }
    if (existing.fingerprint !== fingerprint) {
      throw new BatchConflictError(
        `Batch "${batchId}" was already submitted with different events`,
      )
    }
    if (existing.status === 'processing') {
      throw new BatchConflictError(
        `Batch "${batchId}" is being processed, retry the request`,
      )
    }
    return toResponse(existing, true)
  }

  const results: BatchItemResult[] = []

  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    const error = validateBatchEvent(event, pid)
    if (error) {
      results.push({ index, status: 'failed', error })
      continue
    }
    try {
      await sink.insert({ ...(event as BatchEventItem), pid }, index)
      results.push({ index, status: 'accepted' })
    } catch (reason) {
      results.push({
        index,
        status: 'failed',
        error: {
          code: 'ingest_rejected',
          message:
            reason instanceof Error ? reason.message : String(reason),
        },
      })
    }
  }

  const record: BatchCompletedRecord = {
    version: 1,
    status: 'completed',
    pid,
    batchId,
    fingerprint,
    keyId,
    createdAt: now(),
    results,
  }

  await store.set(key, JSON.stringify(record), ttlSeconds)

  return toResponse(record, false)
}
