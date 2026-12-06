/**
 * Canonical report range / timezone boundary kernel.
 *
 * The dashboard historically derived its window from three different places:
 * the date picker encoded browser-local midnight instants, the SSR BFF
 * truncated ISO strings to UTC calendar dates, and `getGroupFromTo` expanded
 * date-only custom ranges in UTC while the chart buckets were computed in the
 * report timezone. When the browser timezone and the project/report timezone
 * differ (a cross-midnight weekly report), the end day could spill into the
 * next calendar day on the chart endpoint and in the CSV/detail queries, so
 * the summary total, the chart endpoint and the exported/detail rows no
 * longer described the same boundary.
 *
 * This module is the single source of truth for inclusive day boundaries.
 * It is intentionally dependency free so the same rules can be executed by
 * the backend, by the web bundle and by the deterministic verification flow.
 *
 * Rule versions:
 * - `v2` (current default): a `YYYY-MM-DD` .. `YYYY-MM-DD` custom range is
 *   interpreted as *inclusive calendar days in the authoritative report
 *   timezone*: `[startDay 00:00:00, endDay 23:59:59]` in that zone.
 * - `v1` (legacy): the previous behaviour — date-only bounds are treated as
 *   UTC dates and rounded to the requested bucket. Requests without a usable
 *   timezone resolve to `Etc/GMT` (UTC), which keeps historical/legacy
 *   interpretation unchanged.
 * - A single identical date pair (`from === to`) always expands to the whole
 *   day in the report timezone, matching the original single-day behaviour.
 * - Full ISO timestamps keep their exact instants (the picker may still send
 *   explicit boundaries); no day widening is applied.
 */

export const DEFAULT_REPORT_TIMEZONE = 'Etc/GMT'

/** Current inclusive-day boundary rule version. */
export const REPORT_RANGE_RULE_VERSION = 2 as const

export type ReportRangeRuleVersion = 1 | 2

export type ReportRangeKind =
  | 'exact-instant'
  | 'single-day-tz'
  | 'inclusive-days-tz-v2'
  | 'legacy-date-days-utc-v1'

export interface ResolvedReportRange {
  ruleVersion: ReportRangeRuleVersion
  timezone: string
  kind: ReportRangeKind
  /** Inclusive start calendar day (YYYY-MM-DD) in the report timezone. */
  startDay: string | null
  /** Inclusive end calendar day (YYYY-MM-DD) in the report timezone. */
  endDay: string | null
  /**
   * UTC wall-clock bounds formatted `YYYY-MM-DD HH:mm:ss` for ClickHouse
   * `created BETWEEN {groupFromUTC} AND {groupToUTC}` (events are stored as
   * UTC DateTime). The upper bound is inclusive at second precision.
   */
  groupFromUTC: string
  groupToUTC: string
  /**
   * Wall-clock bounds used by the chart axis generator. For timezone day
   * rules these are the report-zone wall boundaries; for exact/legacy rules
   * they are the UTC walls (the axis generator re-interpreted them with the
   * report zone, preserving the historical chart mapping).
   */
  groupFrom: string
  groupTo: string
  /** Epoch milliseconds of the UTC lower bound. */
  startUtcMs: number
  /** Epoch milliseconds of the inclusive upper bound (end of last second). */
  endUtcMs: number
}

export interface ResolveReportRangeOptions {
  from?: string | null
  to?: string | null
  timezone?: string | null
  /** `v1`/`1` restores the legacy UTC-date expansion; default is v2. */
  ruleVersion?: ReportRangeRuleVersion | string | null
  /** Bucket used only by the legacy v1 rounding (minute/hour/day/month/year). */
  timeBucket?: string | null
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/
const WALL_DATETIME_RE = /^\d{4}-\d{2}-\d{2}[ ]\d{2}:\d{2}(:\d{2})?/
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY_MS = 24 * HOUR

const pad2 = (n: number): string => String(n).padStart(2, '0')

export const hasTimeComponent = (value: string): boolean =>
  /\d{2}:\d{2}/.test(value)

/** Validate an IANA timezone; fall back to the legacy UTC zone. */
export const safeReportTimezone = (timezone?: string | null): string => {
  if (!timezone || !timezone.trim()) {
    return DEFAULT_REPORT_TIMEZONE
  }
  const zone = timezone.trim()
  try {
    // Throws RangeError for an unknown zone in every supported runtime.
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(new Date())
    return zone
  } catch {
    return DEFAULT_REPORT_TIMEZONE
  }
}

const parseYmd = (
  ymd: string,
): { year: number; month: number; day: number } => {
  const [year, month, day] = ymd.split('-').map(Number)
  return { year, month, day }
}

const formatYmd = (year: number, month1: number, day: number): string =>
  `${year}-${pad2(month1)}-${pad2(day)}`

export const addDaysYmd = (ymd: string, days: number): string => {
  const { year, month, day } = parseYmd(ymd)
  const date = new Date(Date.UTC(year, month - 1, day))
  date.setUTCDate(date.getUTCDate() + days)
  return formatYmd(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
  )
}

/** Enumerate inclusive YYYY-MM-DD days between two day labels. */
export const enumerateDays = (startDay: string, endDay: string): string[] => {
  const [lo, hi] = startDay <= endDay ? [startDay, endDay] : [endDay, startDay]
  const days: string[] = []
  let cursor = lo
  // Guard against malformed/absurd ranges.
  for (let i = 0; i < 4000 && cursor <= hi; i += 1) {
    days.push(cursor)
    cursor = addDaysYmd(cursor, 1)
  }
  return days
}

const utcWallFromMs = (ms: number): string => {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(
    d.getUTCDate(),
  )} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(
    d.getUTCSeconds(),
  )}`
}

interface ZoneParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const zoneFormatterCache = new Map<string, Intl.DateTimeFormat>()

const getZoneFormatter = (timezone: string): Intl.DateTimeFormat => {
  let formatter = zoneFormatterCache.get(timezone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    zoneFormatterCache.set(timezone, formatter)
  }
  return formatter
}

/**
 * Offset (ms) between UTC and the given zone at `utcInstant`:
 * `wallClock = utcInstant + offset`.
 */
export const getZoneOffsetMs = (
  utcInstant: Date | number,
  timezone: string,
): number => {
  const ms = typeof utcInstant === 'number' ? utcInstant : utcInstant.getTime()
  const parts = getZoneFormatter(timezone).formatToParts(new Date(ms))
  const value = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((p) => p.type === type)
    return part ? Number(part.value) : 0
  }
  // Node/ICU may emit hour "24" for midnight in hour12:false; normalise.
  const hour = value('hour') % 24
  const wallAsUtc = Date.UTC(
    value('year'),
    value('month') - 1,
    value('day'),
    hour,
    value('minute'),
    value('second'),
  )
  return wallAsUtc - ms
}

/** Convert a wall-clock `YYYY-MM-DD HH:mm:ss` in `timezone` to epoch ms. */
export const wallToUtcMs = (
  wall: string,
  timezone: string,
): number => {
  const match = wall.match(
    /^(\d{4})-(\d{2})-(\d{2})[ ](\d{2}):(\d{2})(?::(\d{2}))?$/,
  )
  if (!match) {
    throw new Error(`Invalid wall clock timestamp: ${wall}`)
  }
  const [, y, mo, d, h, mi, s] = match
  const wallAsUtc = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h) % 24,
    Number(mi),
    Number(s ?? 0),
  )
  // Two-pass correction for DST transition ambiguities.
  const offset1 = getZoneOffsetMs(wallAsUtc, timezone)
  const utcGuess = wallAsUtc - offset1
  const offset2 = getZoneOffsetMs(utcGuess, timezone)
  return wallAsUtc - offset2
}

/** Convert an epoch instant to a zone wall-clock `YYYY-MM-DD HH:mm:ss`. */
export const utcMsToZoneWall = (
  ms: number,
  timezone: string,
): string => {
  const parts = getZoneFormatter(timezone).formatToParts(new Date(ms))
  const value = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '00'
  const hour = Number(value('hour')) % 24
  return `${value('year')}-${value('month')}-${value('day')} ${pad2(
    hour,
  )}:${value('minute')}:${value('second')}`
}

/** `YYYY-MM-DD` calendar day of an instant in the given zone. */
export const utcMsToZoneDay = (ms: number, timezone: string): string =>
  utcMsToZoneWall(ms, timezone).slice(0, 10)

const toUtcSecondString = (ms: number): string => utcWallFromMs(ms)

const bucketStartUtc = (
  ymd: string,
  bucket: string | null | undefined,
): string => {
  const { year, month, day } = parseYmd(ymd)
  const base = Date.UTC(year, month - 1, day)
  let ms = base
  if (bucket === 'hour') {
    ms = base
  } else if (bucket === 'minute') {
    ms = base
  } else if (bucket === 'month') {
    ms = Date.UTC(year, month - 1, 1)
  } else if (bucket === 'year') {
    ms = Date.UTC(year, 0, 1)
  }
  return toUtcSecondString(ms)
}

const bucketEndUtc = (
  ymd: string,
  bucket: string | null | undefined,
): string => {
  const { year, month, day } = parseYmd(ymd)
  const dayStart = Date.UTC(year, month - 1, day)
  if (bucket === 'month') {
    return toUtcSecondString(Date.UTC(year, month, 1) - SECOND)
  }
  if (bucket === 'year') {
    return toUtcSecondString(Date.UTC(year + 1, 0, 1) - SECOND)
  }
  if (bucket === 'hour') {
    return toUtcSecondString(dayStart + HOUR - SECOND)
  }
  if (bucket === 'minute') {
    return toUtcSecondString(dayStart + MINUTE - SECOND)
  }
  // day (default): whole UTC day at second precision.
  return toUtcSecondString(dayStart + DAY_MS - SECOND)
}

const normalizeRuleVersion = (
  ruleVersion: ReportRangeRuleVersion | string | null | undefined,
): ReportRangeRuleVersion =>
  ruleVersion === 1 || ruleVersion === '1' || ruleVersion === 'v1'
    ? 1
    : REPORT_RANGE_RULE_VERSION

/**
 * Resolve a custom `from`/`to` pair into the single boundary contract used
 * by summary, chart, breakdown/CSV export and session detail queries.
 */
export const resolveReportRange = (
  options: ResolveReportRangeOptions,
): ResolvedReportRange => {
  const timezone = safeReportTimezone(options.timezone)
  const ruleVersion = normalizeRuleVersion(options.ruleVersion)
  const from = options.from?.trim() ?? ''
  const to = options.to?.trim() ?? ''

  if (!from || !to) {
    throw new Error('resolveReportRange requires both from and to')
  }

  // Exact timestamps (ISO 8601 with time, or "YYYY-MM-DD HH:mm:ss") keep
  // their absolute instants — never widen or shift them.
  if (ISO_DATETIME_RE.test(from) || WALL_DATETIME_RE.test(from) ||
      ISO_DATETIME_RE.test(to) || WALL_DATETIME_RE.test(to)) {
    const startMs = Date.parse(from)
    const endMs = Date.parse(to)
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      throw new Error(`Invalid report range: ${from} .. ${to}`)
    }
    const groupFromUTC = toUtcSecondString(startMs)
    // dayjs `format('YYYY-MM-DD HH:mm:ss')` truncates fractional seconds;
    // keep the same second-precision upper bound for BETWEEN queries.
    const groupToUTC = toUtcSecondString(endMs)
    return {
      ruleVersion,
      timezone,
      kind: 'exact-instant',
      startDay: utcMsToZoneDay(startMs, timezone),
      endDay: utcMsToZoneDay(endMs, timezone),
      groupFromUTC,
      groupToUTC,
      // Historical behaviour: the axis generator receives UTC walls and
      // re-interprets them in the report zone.
      groupFrom: groupFromUTC,
      groupTo: groupToUTC,
      startUtcMs: startMs,
      endUtcMs: endMs,
    }
  }

  if (!DATE_ONLY_RE.test(from) || !DATE_ONLY_RE.test(to)) {
    throw new Error(`Invalid date-only report range: ${from} .. ${to}`)
  }

  // Single day: always the whole day in the report timezone (original rule).
  if (from === to) {
    const startWall = `${from} 00:00:00`
    const endWall = `${from} 23:59:59`
    const startMs = wallToUtcMs(startWall, timezone)
    const endMs = wallToUtcMs(endWall, timezone)
    return {
      ruleVersion,
      timezone,
      kind: 'single-day-tz',
      startDay: from,
      endDay: to,
      groupFromUTC: toUtcSecondString(startMs),
      groupToUTC: toUtcSecondString(endMs),
      groupFrom: startWall,
      groupTo: endWall,
      startUtcMs: startMs,
      endUtcMs: endMs,
    }
  }

  if (ruleVersion === 1) {
    // Legacy contract: date-only bounds are UTC dates rounded to the bucket.
    const groupFromUTC = bucketStartUtc(from, options.timeBucket)
    const groupToUTC = bucketEndUtc(to, options.timeBucket)
    return {
      ruleVersion: 1,
      timezone,
      kind: 'legacy-date-days-utc-v1',
      startDay: from,
      endDay: to,
      groupFromUTC,
      groupToUTC,
      groupFrom: groupFromUTC,
      groupTo: groupToUTC,
      startUtcMs: Date.parse(`${from}T00:00:00Z`),
      endUtcMs: Date.parse(`${to}T23:59:59Z`),
    }
  }

  // v2 unified contract: inclusive calendar days in the report timezone.
  const startWall = `${from} 00:00:00`
  const endWall = `${to} 23:59:59`
  const startMs = wallToUtcMs(startWall, timezone)
  const endMs = wallToUtcMs(endWall, timezone)
  return {
    ruleVersion: REPORT_RANGE_RULE_VERSION,
    timezone,
    kind: 'inclusive-days-tz-v2',
    startDay: from <= to ? from : to,
    endDay: from <= to ? to : from,
    groupFromUTC: toUtcSecondString(startMs),
    groupToUTC: toUtcSecondString(endMs),
    groupFrom: startWall,
    groupTo: endWall,
    startUtcMs: startMs,
    endUtcMs: endMs,
  }
}

/**
 * Build the canonical URL query values for a custom range selected in the
 * date picker. The picker edits browser-local calendar labels; those labels
 * are the inclusive report days and are interpreted in the report timezone by
 * the backend kernel.
 */
export const buildCustomRangeQuery = (input: {
  startDay: string
  endDay: string
  ruleVersion?: ReportRangeRuleVersion | string | null
}): { from: string; to: string; rangeVersion: string } => ({
  from: input.startDay,
  to: input.endDay,
  rangeVersion:
    normalizeRuleVersion(input.ruleVersion) === 1 ? 'v1' : 'v2',
})

/** Extract the browser-local YYYY-MM-DD label of a picker Date cell. */
export const localDayLabel = (date: Date): string =>
  formatYmd(date.getFullYear(), date.getMonth() + 1, date.getDate())
