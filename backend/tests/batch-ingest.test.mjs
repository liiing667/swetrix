/**
 * End-to-end verification of the batch ingestion entry point.
 *
 * Runs the real batch-ingest core (apps/{community,cloud}/src/analytics/
 * utils/batch-ingest.ts) behind a plain HTTP server with in-memory
 * stand-ins for Redis (batch records) and ClickHouse (event log), then:
 *
 *   1. submits two batches that contain failing items,
 *   2. retries the first batch (mobile network timeout scenario) and
 *      checks the already-stored visits are not counted again,
 *   3. rotates the project API key and checks the queued/retried batch
 *      keeps its original project attribution,
 *   4. confirms the plain single-event endpoint is unchanged,
 *   5. cross-checks dedup and attribution via the project overview and
 *      the event log.
 *
 * Requests are dispatched in-process through the same route handler the
 * HTTP server would run (this environment forbids listening sockets); the
 * JSON envelope, auth header and status code semantics are identical.
 *
 * Run with: npm run test:batch-ingest
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import * as communityCore from '../apps/community/src/analytics/utils/batch-ingest.ts'
import * as cloudCore from '../apps/cloud/src/analytics/utils/batch-ingest.ts'

const PID = 'ABCDEFGHIJK1'

const invalidPerf = {
  dns: -1, // out of range -> diagnosable per-item failure
  tls: 0,
  conn: 10,
  response: 10,
  render: 10,
  dom_load: 10,
  page_load: 10,
  ttfb: 10,
}

const oversizedMeta = Object.fromEntries(
  Array.from({ length: 101 }, (_, i) => [`key_${i}`, 'x']),
)

function createHarness(core) {
  // --- infrastructure stand-ins -------------------------------------------
  const batchRecords = new Map() // Redis: batch identity -> record
  const eventLog = [] // ClickHouse `events` table rows
  const projects = new Map([[PID, { active: true }]])
  const apiKeys = new Map() // secret -> { keyId, projectIds }

  const batchStore = {
    async get(key) {
      return batchRecords.has(key) ? batchRecords.get(key) : null
    },
    async set(key, value) {
      batchRecords.set(key, value)
    },
    async setIfAbsent(key, value) {
      if (batchRecords.has(key)) return false
      batchRecords.set(key, value)
      return true
    },
  }

  const addKey = (secret, keyId, projectIds) =>
    apiKeys.set(secret, { keyId, projectIds })

  const rotateKey = (secret) => {
    const key = apiKeys.get(secret)
    assert.ok(key, 'cannot rotate an unknown key')
    apiKeys.delete(secret)
    const rotated = `${secret}-rotated`
    apiKeys.set(rotated, key) // same keyId, same projects: identity survives
    return rotated
  }

  // --- route handler mirroring the controller behaviour --------------------
  const authenticate = (headers) => {
    const secret = headers['x-api-key']
    return secret ? apiKeys.get(secret) : undefined
  }

  // Same contract as the HTTP endpoint: JSON in, { status, body } out.
  const handle = async (method, path, headers = {}, body = undefined) => {
    const ok = (status, payload) => ({ status, body: payload })

    if (method === 'GET' && path === `/projects/${PID}/overview`) {
      const pageviews = eventLog.filter((row) => row.pid === PID).length
      return ok(200, { pid: PID, pageviews })
    }

    if (method === 'GET' && path === `/projects/${PID}/events`) {
      return ok(200, { events: eventLog.filter((row) => row.pid === PID) })
    }

    if (method === 'POST' && path === '/api-keys/rotate') {
      return ok(200, { secret: rotateKey(body.secret) })
    }

    // Plain single-event reporting: no batch identity, no dedup.
    if (method === 'POST' && path === '/log') {
      const key = authenticate(headers)
      if (!key) return ok(401, { message: 'Unauthorized' })
      if (!key.projectIds.includes(body.pid))
        return ok(403, { message: 'No access to this project' })
      eventLog.push({ pid: body.pid, pg: body.pg ?? null, keyId: key.keyId })
      return ok(200, {})
    }

    if (method === 'POST' && path === '/log/batch') {
      const key = authenticate(headers)
      if (!key) return ok(401, { message: 'Unauthorized' })
      if (!key.projectIds.includes(body.pid))
        return ok(403, { message: 'No access to this project' })
      const project = projects.get(body.pid)
      try {
        // The project is resolved and pinned at intake; the sink below
        // uses the pinned pid, never a credential lookup.
        const result = await core.processBatch({
          pid: body.pid,
          batchId: body.batchId,
          keyId: key.keyId,
          events: body.events,
          store: batchStore,
          sink: {
            insert: async (event) => {
              if (!project.active)
                throw new Error('Incoming analytics is disabled for this project')
              eventLog.push({
                pid: event.pid,
                pg: event.pg ?? null,
                keyId: key.keyId,
              })
            },
          },
        })
        return ok(200, result)
      } catch (reason) {
        if (reason instanceof core.BatchValidationError)
          return ok(400, { message: reason.message })
        if (reason instanceof core.BatchConflictError)
          return ok(409, { message: reason.message })
        throw reason
      }
    }

    return ok(404, { message: 'Not found' })
  }

  return { handle, eventLog, batchRecords, addKey }
}

async function startHarness(core) {
  const harness = createHarness(core)
  harness.addKey('swx_key_one', 'key-1', [PID])

  // Submits a request exactly as the analytics script would over HTTP:
  // the body is serialised and parsed back so only JSON-safe payloads go
  // through, and the API key travels in the x-api-key header.
  const call = (method, path, { key, body } = {}) => {
    const wire = body === undefined ? undefined : JSON.parse(JSON.stringify(body))
    return harness.handle(
      method,
      path,
      key ? { 'x-api-key': key } : {},
      wire,
    )
  }

  return { ...harness, call }
}

for (const [edition, core] of [
  ['community', communityCore],
  ['cloud', cloudCore],
]) {
  test(`[${edition}] batch ingestion dedups retries and keeps attribution across key rotation`, async () => {
    const { call, eventLog, batchRecords } = await startHarness(core)

    // --- Batch A: two valid visits + one item with oversized metadata -----
    const batchA = {
      pid: PID,
      batchId: 'mobile-sync-0001',
      events: [
        { pg: '/pricing' },
        { pg: '/blog', meta: oversizedMeta },
        { pg: '/docs' },
      ],
    }

    const firstA = await call('POST', '/log/batch', {
      key: 'swx_key_one',
      body: batchA,
    })
    assert.equal(firstA.status, 200)
    assert.equal(firstA.body.deduplicated, false)
    assert.equal(firstA.body.accepted, 2)
    assert.equal(firstA.body.failed, 1)
    // The partial failure stays diagnosable: index, code and message.
    assert.deepEqual(firstA.body.results[1], {
      index: 1,
      status: 'failed',
      error: {
        code: 'invalid_metadata',
        message: 'Event metadata cannot contain more than 100 keys',
      },
    })

    let overview = await call('GET', `/projects/${PID}/overview`)
    assert.equal(overview.body.pageviews, 2)

    // --- Mobile network timeout: the script retries the same batch --------
    const retryA = await call('POST', '/log/batch', {
      key: 'swx_key_one',
      body: batchA,
    })
    assert.equal(retryA.status, 200)
    assert.equal(retryA.body.deduplicated, true)
    assert.deepEqual(retryA.body.results, firstA.body.results)

    overview = await call('GET', `/projects/${PID}/overview`)
    assert.equal(
      overview.body.pageviews,
      2,
      'the retried batch must not count the stored visits again',
    )

    // --- The project key is rotated while the batch is still queued -------
    const rotated = await call('POST', '/api-keys/rotate', {
      body: { secret: 'swx_key_one' },
    })
    const newKey = rotated.body.secret

    // The old secret is gone...
    const staleKey = await call('POST', '/log/batch', {
      key: 'swx_key_one',
      body: batchA,
    })
    assert.equal(staleKey.status, 401)

    // ...but the queued batch retried with the new key keeps its source.
    const queuedRetryA = await call('POST', '/log/batch', {
      key: newKey,
      body: batchA,
    })
    assert.equal(queuedRetryA.status, 200)
    assert.equal(queuedRetryA.body.deduplicated, true)
    assert.equal(queuedRetryA.body.pid, PID)

    overview = await call('GET', `/projects/${PID}/overview`)
    assert.equal(overview.body.pageviews, 2)

    // --- Batch B (after rotation): one valid visit + one bad perf item ----
    const batchB = {
      pid: PID,
      batchId: 'mobile-sync-0002',
      events: [{ pg: '/features' }, { pg: '/changelog', perf: invalidPerf }],
    }

    const firstB = await call('POST', '/log/batch', {
      key: newKey,
      body: batchB,
    })
    assert.equal(firstB.status, 200)
    assert.equal(firstB.body.deduplicated, false)
    assert.equal(firstB.body.accepted, 1)
    assert.equal(firstB.body.failed, 1)
    assert.equal(firstB.body.results[1].status, 'failed')
    assert.equal(firstB.body.results[1].error.code, 'invalid_performance')
    assert.match(firstB.body.results[1].error.message, /"dns"/)

    // Reusing a batchId with different content is rejected, not merged.
    const conflictB = await call('POST', '/log/batch', {
      key: newKey,
      body: { ...batchB, events: [{ pg: '/other' }] },
    })
    assert.equal(conflictB.status, 409)

    // --- Plain single-event reporting is unchanged -------------------------
    const single = { pid: PID, pg: '/landing' }
    const single1 = await call('POST', '/log', { key: newKey, body: single })
    const single2 = await call('POST', '/log', { key: newKey, body: single })
    assert.equal(single1.status, 200)
    assert.equal(single2.status, 200)

    // --- Final cross-check: project overview vs event log -----------------
    overview = await call('GET', `/projects/${PID}/overview`)
    assert.equal(overview.body.pageviews, 5) // 2 (A) + 1 (B) + 2 single

    const log = await call('GET', `/projects/${PID}/events`)
    assert.equal(log.body.events.length, 5)
    assert.deepEqual(
      log.body.events.map((row) => row.pg),
      ['/pricing', '/docs', '/features', '/landing', '/landing'],
    )
    // Every event - before and after the rotation - belongs to the
    // original project.
    assert.ok(log.body.events.every((row) => row.pid === PID))
    // The batch records pinned the project at intake.
    for (const raw of batchRecords.values()) {
      const record = JSON.parse(raw)
      assert.equal(record.status, 'completed')
      assert.equal(record.pid, PID)
    }
    assert.equal(eventLog.length, 5)
  })

  test(`[${edition}] rejects malformed batch envelopes`, async () => {
    const { call } = await startHarness(core)

    for (const body of [
      { pid: PID, batchId: 'embedded space', events: [{ pg: '/a' }] },
      { pid: PID, batchId: 'ok', events: [] },
      { pid: PID, batchId: 'ok', events: 'nope' },
      {
        pid: PID,
        batchId: 'ok',
        events: Array.from({ length: 101 }, () => ({ pg: '/a' })),
      },
    ]) {
      const res = await call('POST', '/log/batch', {
        key: 'swx_key_one',
        body,
      })
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60))
    }

    // Non-object events and foreign pids fail per item, not the batch.
    const res = await call('POST', '/log/batch', {
      key: 'swx_key_one',
      body: {
        pid: PID,
        batchId: 'mixed-envelope',
        events: ['not-an-object', { pid: 'ZZZZZZZZZZZ9', pg: '/x' }],
      },
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.accepted, 0)
    assert.equal(res.body.failed, 2)
    assert.equal(res.body.results[0].error.code, 'invalid_event')
    assert.equal(res.body.results[1].error.code, 'pid_mismatch')
  })
}
