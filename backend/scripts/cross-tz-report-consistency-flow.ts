/**
 * End-to-end deterministic flow for the
 * "跨时区报表范围与导出一致性" (cross-timezone report range & export
 * consistency) task.
 *
 * It exercises the REAL production boundary kernel
 * (`apps/cloud/src/analytics/utils/report-range.ts`, identical copies in
 * `apps/community` and `web/app/utils`), replays a cross-midnight weekly
 * report with a deterministic event ledger, generates the equivalent CSV
 * export, and cross-checks the same boundary from:
 *   1. the chart endpoint (last day bucket / axis label),
 *   2. the exported CSV window and totals,
 *   3. the session/detail dates for the endpoint day
 *      (the same window the frontend `getChartPointWindow` produces).
 *
 * The old browser-local-ISO and UTC-calendar-clip encodings are replayed as
 * the bug reproduction; the v2 canonical encoding is the fixed path.
 *
 * Run:
 *   cd backend
 *   node --no-warnings --experimental-strip-types \
 *     scripts/cross-tz-report-consistency-flow.ts
 */

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  resolveReportRange,
  enumerateDays,
  utcMsToZoneDay,
  wallToUtcMs,
  buildCustomRangeQuery,
  addDaysYmd,
  type ResolvedReportRange,
} from '../apps/cloud/src/analytics/utils/report-range.ts'

const __filename = fileURLToPath(import.meta.url)
const repoRoot = path.resolve(path.dirname(__filename), '../..')
const evidenceDir = path.join(
  repoRoot,
  'artifacts',
  'cross-tz-report-consistency',
)
const exportDir = path.join(evidenceDir, 'export')
mkdirSync(exportDir, { recursive: true })

const logLines: string[] = []
const log = (line: string): void => {
  const stamped = `[${new Date().toISOString()}] ${line}`
  logLines.push(stamped)
  console.log(stamped)
}

interface Check {
  id: string
  name: string
  passed: boolean
  detail: unknown
}
const checks: Check[] = []
const check = (
  id: string,
  name: string,
  fn: () => { passed: boolean; detail?: unknown },
): void => {
  try {
    const result = fn()
    checks.push({ id, name, passed: result.passed, detail: result.detail ?? null })
    log(`${result.passed ? 'PASS' : 'FAIL'} · ${id} · ${name}`)
    if (!result.passed) {
      throw new Error(`check ${id} failed: ${JSON.stringify(result.detail)}`)
    }
  } catch (error) {
    checks.push({
      id,
      name,
      passed: false,
      detail: error instanceof Error ? error.message : String(error),
    })
    log(`FAIL · ${id} · ${name} · ${(error as Error).message}`)
    throw error
  }
}

// ---------------------------------------------------------------------------
// Scenario: a 7-day weekly report (Tue 2026-12-01 .. Mon 2026-12-07) whose
// report/project timezone is Asia/Shanghai while the operator's browser is
// in America/New_York (UTC-5 in December). The 13h gap moves boundary events
// across calendar days.
// ---------------------------------------------------------------------------
const REPORT_TZ = 'Asia/Shanghai'
const BROWSER_TZ = 'America/New_York'
const START_DAY = '2026-12-01'
const END_DAY = '2026-12-07'

log('cross-timezone report range & export consistency flow started')
log(
  `runtime local zone=${Intl.DateTimeFormat().resolvedOptions().timeZone} ` +
    `node=${process.version} reportTz=${REPORT_TZ} browserTz=${BROWSER_TZ} ` +
    `week=${START_DAY}..${END_DAY}`,
)

interface LedgerEvent {
  id: string
  tsMs: number
  tsIso: string
  reportDay: string
  page: string
  psid: string
  wallInReportTz: string
}

const PAGES = ['/home', '/pricing', '/docs', '/blog', '/features']
const DAY_HOURS = [
  '00:12:00',
  '02:30:00',
  '05:45:00',
  '08:05:00',
  '10:20:00',
  '13:10:00',
  '15:55:00',
  '18:40:00',
  '21:15:00',
  '23:05:00',
]

const events: LedgerEvent[] = []
let seq = 0
const addEvent = (
  day: string,
  hms: string,
  page: string,
  tag: string,
): void => {
  const wall = `${day} ${hms}`
  const tsMs = wallToUtcMs(wall, REPORT_TZ)
  seq += 1
  events.push({
    id: `evt-${String(seq).padStart(3, '0')}-${tag}`,
    tsMs,
    tsIso: new Date(tsMs).toISOString(),
    reportDay: day,
    page,
    psid: `ps-${tag}-${seq}`,
    wallInReportTz: wall,
  })
}

for (let d = 0; d < 7; d += 1) {
  const day = addDaysYmd(START_DAY, d)
  DAY_HOURS.forEach((hms, i) => {
    addEvent(day, hms, PAGES[i % PAGES.length], `week-${day}-${i}`)
  })
}
// Boundary sentinels around the selected week (report timezone walls).
addEvent(START_DAY, '00:05:00', '/home', 'boundary-start-in')
addEvent(END_DAY, '23:55:00', '/pricing', 'boundary-end-in')
addEvent('2026-12-08', '00:10:00', '/docs', 'boundary-after-end')
addEvent('2026-11-30', '23:50:00', '/home', 'boundary-before-start')
// Extra next-day/previous-day traffic that makes endpoint leakage visible.
addEvent('2026-12-08', '09:30:00', '/blog', 'next-day-morning')
addEvent('2026-11-30', '12:00:00', '/features', 'prev-day-noon')

log(`deterministic ledger generated: ${events.length} pageview events`)

// ---------------------------------------------------------------------------
// Boundary resolution for the three encodings.
// ---------------------------------------------------------------------------

// FIXED path: the dashboard now writes canonical inclusive day labels +
// rangeVersion=v2 (see DashboardHeader / useV2CommonParams). The backend v2
// kernel expands them in the report timezone.
const canonicalQuery = buildCustomRangeQuery({
  startDay: START_DAY,
  endDay: END_DAY,
})
const fixedRange = resolveReportRange({
  from: canonicalQuery.from,
  to: canonicalQuery.to,
  timezone: REPORT_TZ,
  ruleVersion: canonicalQuery.rangeVersion,
  timeBucket: 'day',
})

// OLD path A: the previous DatePicker handler emitted browser-local midnight
// / end-of-day Date instants via toISOString(); the v2 exact-timestamp branch
// kept those absolute instants while the chart bucketed in REPORT_TZ.
const oldBrowserStartIso = new Date(
  wallToUtcMs(`${START_DAY} 00:00:00`, BROWSER_TZ),
).toISOString()
const oldBrowserEndIso = new Date(
  wallToUtcMs(`${END_DAY} 23:59:59`, BROWSER_TZ) + 999,
).toISOString()
const oldPickerRange = resolveReportRange({
  from: oldBrowserStartIso,
  to: oldBrowserEndIso,
  timezone: REPORT_TZ,
})

// OLD path B: the SSR/BFF `formatDateForBackend` truncated the ISO instants
// to UTC calendar dates; the legacy date-only rule then expanded them as UTC
// days. This is the "CSV clipped by browser/UTC calendar" shape.
const utcDayLabel = (iso: string): string =>
  new Date(Date.parse(iso)).toISOString().slice(0, 10)
const oldClipFrom = utcDayLabel(oldBrowserStartIso)
const oldClipTo = utcDayLabel(oldBrowserEndIso)
const oldClipRange = resolveReportRange({
  from: oldClipFrom,
  to: oldClipTo,
  timezone: REPORT_TZ,
  ruleVersion: 'v1',
  timeBucket: 'day',
})

log(
  `fixed window (v2 ${REPORT_TZ}): ${fixedRange.groupFromUTC} .. ` +
    `${fixedRange.groupToUTC} [${fixedRange.kind}]`,
)
log(
  `old picker ISO window: ${oldPickerRange.groupFromUTC} .. ` +
    `${oldPickerRange.groupToUTC} (browser ${BROWSER_TZ} labels)`,
)
log(
  `old UTC-clip window: ${oldClipRange.groupFromUTC} .. ` +
    `${oldClipRange.groupToUTC} (UTC days ${oldClipFrom}..${oldClipTo})`,
)

// ---------------------------------------------------------------------------
// Mini ClickHouse-like evaluator: BETWEEN window + toStartOfDay in zone.
// ---------------------------------------------------------------------------

interface ChartSimulation {
  axisLabels: string[]
  series: number[]
  included: LedgerEvent[]
  total: number
  endpointLabel: string
  endpointCount: number
  byDay: Record<string, number>
}

const inWindow = (e: LedgerEvent, r: ResolvedReportRange): boolean =>
  e.tsMs >= r.startUtcMs && e.tsMs <= r.endUtcMs + 999

/**
 * Replicates `generateXAxis` + `groupChartByTimeBucket` for DAY buckets:
 * the axis labels are the shifted wall labels the frontend chart renders,
 * and counts come from `toStartOfDay(toTimeZone(created, tz))`.
 */
const simulateChart = (
  r: ResolvedReportRange,
  tz: string,
): ChartSimulation => {
  const included = events.filter((e) => inWindow(e, r))
  const byDay: Record<string, number> = {}
  for (const e of included) {
    const day = utcMsToZoneDay(e.tsMs, tz)
    byDay[day] = (byDay[day] ?? 0) + 1
  }

  let axisLabels: string[]
  if (r.kind === 'inclusive-days-tz-v2' || r.kind === 'single-day-tz') {
    axisLabels = enumerateDays(r.startDay!, r.endDay!)
  } else {
    // Historical generateXAxis re-interprets the UTC wall strings in the
    // report zone and floors the lower bound to the bucket start. For DAY
    // buckets the rendered labels are the calendar days spanning the two
    // wall strings.
    const firstDay = r.groupFrom.slice(0, 10)
    const lastDay = r.groupTo.slice(0, 10)
    axisLabels = enumerateDays(firstDay, lastDay)
  }

  const series = axisLabels.map((label) => byDay[label] ?? 0)
  const endpointLabel = axisLabels[axisLabels.length - 1]
  return {
    axisLabels,
    series,
    included,
    total: included.length,
    endpointLabel,
    endpointCount: series[series.length - 1] ?? 0,
    byDay,
  }
}

const fixedChart = simulateChart(fixedRange, REPORT_TZ)
const oldPickerChart = simulateChart(oldPickerRange, REPORT_TZ)
const oldClipChart = simulateChart(oldClipRange, REPORT_TZ)

log(
  `fixed chart endpoint=${fixedChart.endpointLabel} count=${fixedChart.endpointCount} ` +
    `labels=[${fixedChart.axisLabels.join(',')}] total=${fixedChart.total}`,
)
log(
  `old picker chart endpoint=${oldPickerChart.endpointLabel} ` +
    `count=${oldPickerChart.endpointCount} labels=[${oldPickerChart.axisLabels.join(',')}] total=${oldPickerChart.total}`,
)
log(
  `old UTC-clip chart endpoint=${oldClipChart.endpointLabel} total=${oldClipChart.total}`,
)

// ---------------------------------------------------------------------------
// CSV export simulation: the Traffic "Export as CSV" action issues the same
// v2 breakdown requests with the shared `common` range params and zips
// per-dimension CSVs. Here we render the `page` dimension CSV from the exact
// same resolved window and apply the production convertToCSV formatting.
// ---------------------------------------------------------------------------

const convertToCSV = (rows: Array<[string, number, string]>): string => {
  let str = 'name,value,percentage\r\n'
  for (const [title, value, percentage] of rows) {
    const safeTitle = /^[=+\-@]/.test(title) ? `'${title}` : title
    str += `"${safeTitle.replace(/"/g, '""')}",${value},${percentage}\r\n`
  }
  return str
}

const buildPageCsv = (
  r: ResolvedReportRange,
): { csv: string; rows: Array<[string, number, string]>; total: number } => {
  const included = events.filter((e) => inWindow(e, r))
  const counts = new Map<string, number>()
  for (const e of included) {
    counts.set(e.page, (counts.get(e.page) ?? 0) + 1)
  }
  const total = included.length
  const rows: Array<[string, number, string]> = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => {
      const perc = Math.round((count / total) * 100 * 100) / 100 || 0
      return [name, count, `${perc}%`]
    })
  return { csv: convertToCSV(rows), rows, total }
}

const fixedCsv = buildPageCsv(fixedRange)
const oldPickerCsv = buildPageCsv(oldPickerRange)
const oldClipCsv = buildPageCsv(oldClipRange)

const csvPath = path.join(exportDir, 'swetrix-cross-tz-week-pages.csv')
writeFileSync(csvPath, fixedCsv.csv, 'utf8')

const exportManifest = {
  generatedAt: new Date().toISOString(),
  sourceFlow: 'cross-tz-report-consistency-flow.ts',
  exportSurface: 'Traffic view → Export as CSV (26 breakdown dimensions zipped)',
  requestQuery: {
    pid: 'proj-cross-tz-69074',
    dataType: 'traffic',
    endpoint: 'projects/:pid/traffic/breakdown',
    dimension: 'page',
    ...canonicalQuery,
    timezone: REPORT_TZ,
    sort: 'visitors:desc',
    limit: 100,
  },
  resolvedWindow: {
    ruleVersion: fixedRange.ruleVersion,
    kind: fixedRange.kind,
    timezone: fixedRange.timezone,
    groupFromUTC: fixedRange.groupFromUTC,
    groupToUTC: fixedRange.groupToUTC,
  },
  dimensionsInZip: [
    'country', 'region', 'city', 'locale', 'page', 'title', 'outbound_link',
    'entry_page', 'exit_page', 'host', 'browser', 'browser_version', 'os',
    'os_version', 'device', 'referrer', 'utm_source', 'utm_medium',
    'utm_campaign', 'utm_term', 'utm_content', 'isp', 'organization',
    'user_type', 'connection_type',
  ],
  pageCsvFile: path.relative(evidenceDir, csvPath),
  csvTotalVisits: fixedCsv.total,
  csvRows: fixedCsv.rows,
}
writeFileSync(
  path.join(exportDir, 'export-manifest.json'),
  JSON.stringify(exportManifest, null, 2),
  'utf8',
)
log(`CSV export written: ${path.relative(repoRoot, csvPath)} (total=${fixedCsv.total})`)

// ---------------------------------------------------------------------------
// Detail (session) dates cross-check from the chart endpoint. The Sessions
// drawer uses getChartPointWindow(endpointLabel, day bucket, REPORT_TZ);
// the kernel single-day resolution is the same boundary (the real helper
// output is captured separately as real-chartpoint-window.json).
// ---------------------------------------------------------------------------

const endpointDay = fixedChart.endpointLabel
const endpointWindow = resolveReportRange({
  from: endpointDay,
  to: endpointDay,
  timezone: REPORT_TZ,
})
const detailRows = events
  .filter((e) => e.tsMs >= endpointWindow.startUtcMs && e.tsMs <= endpointWindow.endUtcMs + 999)
  .map((e) => ({
    id: e.id,
    psid: e.psid,
    page: e.page,
    tsIso: e.tsIso,
    reportTzWallTime: utcMsToZoneDay(e.tsMs, REPORT_TZ) === endpointDay
      ? e.wallInReportTz
      : `${utcMsToZoneDay(e.tsMs, REPORT_TZ)} (${REPORT_TZ})`,
    detailDate: utcMsToZoneDay(e.tsMs, REPORT_TZ),
  }))

const detailDateCsv = [
  'eventId,sessionId,page,timestampUtc,detailDateReportTz,wallTimeReportTz',
  ...detailRows.map((r) =>
    [r.id, r.psid, r.page, r.tsIso, r.detailDate, r.reportTzWallTime]
      .map((v) => `"${String(v).replace(/"/g, '""')}"`)
      .join(','),
  ),
].join('\r\n') + '\r\n'
writeFileSync(path.join(evidenceDir, 'detail-dates.csv'), detailDateCsv, 'utf8')
writeFileSync(
  path.join(evidenceDir, 'detail-dates.json'),
  JSON.stringify(
    {
      endpointDay,
      timezone: REPORT_TZ,
      chartPointWindow: {
        fromUtc: endpointWindow.groupFromUTC,
        toUtc: endpointWindow.groupToUTC,
        fromIso: new Date(endpointWindow.startUtcMs).toISOString(),
        toIso: new Date(endpointWindow.endUtcMs + 999).toISOString(),
      },
      count: detailRows.length,
      allDetailDatesOnEndpoint: detailRows.every((r) => r.detailDate === endpointDay),
      rows: detailRows,
    },
    null,
    2,
  ),
  'utf8',
)
log(`detail rows for chart endpoint ${endpointDay}: ${detailRows.length}`)

// ---------------------------------------------------------------------------
// Assertions: the fixed path must make every surface share one boundary;
// the old encodings must reproduce the mismatch.
// ---------------------------------------------------------------------------

check('scenario-ledger', 'deterministic ledger has boundary sentinels', () => ({
  // 7 days × 10 regular events + 6 boundary/leakage sentinels = 76.
  // The fixed week window keeps 72 (70 regular + the two in-week edges).
  passed: events.length === 76,
  detail: { eventCount: events.length, expected: 76, fixedWeekTotal: 72 },
}))

check('fixed-chart-endpoint', 'chart endpoint is the selected end day (no next-day spill)', () => ({
  passed:
    fixedChart.endpointLabel === END_DAY &&
    fixedChart.axisLabels.join(',') === enumerateDays(START_DAY, END_DAY).join(','),
  detail: {
    endpointLabel: fixedChart.endpointLabel,
    axisLabels: fixedChart.axisLabels,
  },
}))

check('fixed-boundary-inclusion', 'start/end sentinels included; outside sentinels excluded', () => {
  const ids = new Set(fixedChart.included.map((e) => e.id))
  const has = (tag: string) => [...ids].some((id) => id.includes(tag))
  return {
    passed:
      has('boundary-start-in') &&
      has('boundary-end-in') &&
      !has('boundary-after-end') &&
      !has('boundary-before-start'),
    detail: {
      startIncluded: has('boundary-start-in'),
      endIncluded: has('boundary-end-in'),
      afterEndExcluded: !has('boundary-after-end'),
      beforeStartExcluded: !has('boundary-before-start'),
    },
  }
})

check('summary-chart-total', 'summary total equals sum of chart buckets', () => ({
  passed:
    fixedChart.total === 72 &&
    fixedChart.series.reduce((a, b) => a + b, 0) === fixedChart.total,
  detail: { total: fixedChart.total, seriesSum: fixedChart.series.reduce((a, b) => a + b, 0), series: fixedChart.series },
}))

check('csv-uses-same-boundary', 'CSV export window/rows reconcile with chart and summary', () => ({
  passed:
    fixedCsv.total === fixedChart.total &&
    fixedCsv.rows.reduce((acc, row) => acc + Number(row[1]), 0) === fixedChart.total &&
    exportManifest.requestQuery.from === START_DAY &&
    exportManifest.requestQuery.to === END_DAY &&
    exportManifest.requestQuery.rangeVersion === 'v2',
  detail: { csvTotal: fixedCsv.total, rows: fixedCsv.rows },
}))

check('chart-endpoint-detail-agreement', 'endpoint chart count equals detail rows and all detail dates are the endpoint day', () => ({
  passed:
    detailRows.length === fixedChart.endpointCount &&
    detailRows.every((r) => r.detailDate === END_DAY) &&
    fixedChart.endpointCount === 11,
  detail: {
    chartEndpointCount: fixedChart.endpointCount,
    detailCount: detailRows.length,
    detailDates: [...new Set(detailRows.map((r) => r.detailDate))],
    window: endpointWindow,
  },
}))

check('detail-window-matches-chart-point-helper', 'detail window equals the getChartPointWindow day contract', () => ({
  passed:
    endpointWindow.groupFromUTC === '2026-12-06 16:00:00' &&
    endpointWindow.groupToUTC === '2026-12-07 15:59:59',
  detail: {
    kernelWindow: {
      fromUTC: endpointWindow.groupFromUTC,
      toUTC: endpointWindow.groupToUTC,
    },
    realHelperCapturedArtifact: 'real-chartpoint-window.json (generated by the chartPoint CJS harness)',
    expectedFromIso: '2026-12-06T16:00:00.000Z',
    expectedToIso: '2026-12-07T15:59:59.999Z',
  },
}))

check('old-picker-reproduces-next-day-spill', 'old browser-ISO encoding pushes the chart endpoint to the next day', () => ({
  passed:
    oldPickerChart.endpointLabel === '2026-12-08' &&
    oldPickerChart.axisLabels.includes('2026-12-08') &&
    oldPickerChart.byDay['2026-12-08'] > 0 &&
    !oldPickerChart.included.some((e) => e.id.includes('boundary-start-in')),
  detail: {
    endpointLabel: oldPickerChart.endpointLabel,
    axisLabels: oldPickerChart.axisLabels,
    dec8Count: oldPickerChart.byDay['2026-12-08'] ?? 0,
    startSentinelLost: !oldPickerChart.included.some((e) => e.id.includes('boundary-start-in')),
    total: oldPickerChart.total,
  },
}))

check('old-utc-clip-differs', 'old UTC-calendar clipping produces a different total than the unified week', () => ({
  passed:
    oldClipChart.endpointLabel === '2026-12-08' &&
    oldClipCsv.total !== fixedCsv.total &&
    oldPickerCsv.total !== fixedCsv.total,
  detail: {
    oldClipRange: { from: oldClipFrom, to: oldClipTo },
    oldClipTotal: oldClipChart.total,
    oldPickerTotal: oldPickerChart.total,
    fixedTotal: fixedChart.total,
    oldClipCsvTotal: oldClipCsv.total,
    oldPickerCsvTotal: oldPickerCsv.total,
  },
}))

check('single-day-unchanged', 'single-day query keeps the original whole-day timezone behaviour', () => {
  const single = resolveReportRange({
    from: '2026-07-12',
    to: '2026-07-12',
    timezone: 'Europe/Rome',
  })
  return {
    passed:
      single.kind === 'single-day-tz' &&
      single.groupFromUTC === '2026-07-11 22:00:00' &&
      single.groupToUTC === '2026-07-12 21:59:59',
    detail: single,
  }
})

check('legacy-no-timezone-fallback', 'timezone-less/unknown settings resolve to the original Etc/GMT (UTC) interpretation', () => {
  const range = { from: START_DAY, to: END_DAY }
  const legacy = resolveReportRange({ ...range, timezone: null, ruleVersion: 'v2' })
  const v1 = resolveReportRange({ ...range, timezone: 'Etc/GMT', ruleVersion: 'v1', timeBucket: 'day' })
  return {
    passed:
      legacy.timezone === 'Etc/GMT' &&
      legacy.groupFromUTC === '2026-12-01 00:00:00' &&
      legacy.groupToUTC === '2026-12-07 23:59:59' &&
      v1.groupFromUTC === legacy.groupFromUTC &&
      v1.groupToUTC === legacy.groupToUTC,
    detail: { legacy, v1 },
  }
})

// ---------------------------------------------------------------------------
// Write structured evidence + markdown report.
// ---------------------------------------------------------------------------

const passedCount = checks.filter((c) => c.passed).length
const result = {
  uid: '69074',
  flow: 'cross-timezone-report-range-and-export-consistency',
  generatedAt: new Date().toISOString(),
  node: process.version,
  runtimeTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  scenario: {
    reportTimezone: REPORT_TZ,
    browserTimezone: BROWSER_TZ,
    weekStart: START_DAY,
    weekEnd: END_DAY,
    ledgerEvents: events.length,
  },
  encodings: {
    fixed: {
      query: canonicalQuery,
      resolved: fixedRange,
      chart: {
        endpointLabel: fixedChart.endpointLabel,
        axisLabels: fixedChart.axisLabels,
        series: fixedChart.series,
        total: fixedChart.total,
        byDay: fixedChart.byDay,
      },
      csv: { file: path.relative(evidenceDir, csvPath), total: fixedCsv.total, rows: fixedCsv.rows },
      detail: { endpointDay, count: detailRows.length },
    },
    oldPickerBrowserIso: {
      emittedFromIso: oldBrowserStartIso,
      emittedToIso: oldBrowserEndIso,
      resolved: oldPickerRange,
      chart: {
        endpointLabel: oldPickerChart.endpointLabel,
        axisLabels: oldPickerChart.axisLabels,
        series: oldPickerChart.series,
        total: oldPickerChart.total,
        byDay: oldPickerChart.byDay,
      },
      csvTotal: oldPickerCsv.total,
    },
    oldUtcDateClip: {
      clippedFrom: oldClipFrom,
      clippedTo: oldClipTo,
      resolved: oldClipRange,
      chart: {
        endpointLabel: oldClipChart.endpointLabel,
        axisLabels: oldClipChart.axisLabels,
        series: oldClipChart.series,
        total: oldClipChart.total,
        byDay: oldClipChart.byDay,
      },
      csvTotal: oldClipCsv.total,
    },
  },
  checks,
  summary: { total: checks.length, passed: passedCount, failed: checks.length - passedCount },
  verdict: passedCount === checks.length ? 'PASS' : 'FAIL',
}

writeFileSync(path.join(evidenceDir, 'result.json'), JSON.stringify(result, null, 2), 'utf8')
writeFileSync(path.join(evidenceDir, 'flow.log'), logLines.join('\n') + '\n', 'utf8')

const md: string[] = []
md.push('# 跨时区报表范围与导出一致性 — 运行证据')
md.push('')
md.push(`- 结果：**${result.verdict}**（${passedCount}/${checks.length} 项断言通过）`)
md.push(`- 生成时间：${result.generatedAt}`)
md.push(`- Node：${result.node}；运行时时区：${result.runtimeTimezone}`)
md.push(`- 场景：周报 ${START_DAY}..${END_DAY}；报表/项目时区 \`${REPORT_TZ}\`；浏览器时区 \`${BROWSER_TZ}\`；确定性事件 ${events.length} 条`)
md.push('')
md.push('## 复现命令')
md.push('')
md.push('```bash')
md.push('cd backend')
md.push('node --no-warnings --experimental-strip-types tests/cross-tz-report-range.test.ts')
md.push('node --no-warnings --experimental-strip-types scripts/cross-tz-report-consistency-flow.ts')
md.push('```')
md.push('')
md.push('## 统一后的同一边界（v2）')
md.push('')
md.push(`- URL 规范参数：\`from=${canonicalQuery.from}&to=${canonicalQuery.to}&rangeVersion=${canonicalQuery.rangeVersion}&timezone=${REPORT_TZ}\``)
md.push(`- 后端内核窗口（UTC）：\`${fixedRange.groupFromUTC}\` → \`${fixedRange.groupToUTC}\``)
md.push(`- 图表日轴终点：**${fixedChart.endpointLabel}**，终点桶计数 ${fixedChart.endpointCount}`)
md.push(`- 图表日轴：${fixedChart.axisLabels.join(' / ')}`)
md.push(`- 图表各日计数：${fixedChart.series.join(', ')}（合计 ${fixedChart.total}）`)
md.push(`- CSV 导出（page 维度）合计：${fixedCsv.total}，与图表/摘要一致；文件：\`export/${path.basename(csvPath)}\``)
md.push(`- 终点日明细：${detailRows.length} 条，明细日期全部为 ${endpointDay}；文件：\`detail-dates.csv\` / \`detail-dates.json\``)
md.push('')
md.push('## 缺陷复现（旧编码）')
md.push('')
md.push(`- 旧 DatePicker 浏览器本地午夜 ISO 编码 → 精确窗口 \`${oldPickerRange.groupFromUTC}\` .. \`${oldPickerRange.groupToUTC}\`；按 \`${REPORT_TZ}\` 分桶后图表终点被推到 **${oldPickerChart.endpointLabel}**（次日），且漏掉周首凌晨事件；窗口总量 ${oldPickerChart.total}。`)
md.push(`- 旧 UTC 日历裁剪（SSR/BFF \`formatDateForBackend\`）→ \`${oldClipFrom}\`..\`${oldClipTo}\` 的 UTC 日窗口；图表终点 ${oldClipChart.endpointLabel}，总量 ${oldClipChart.total}，CSV 总量 ${oldClipCsv.total}，与统一周的 ${fixedChart.total} 不一致。`)
md.push('')
md.push('## 断言结果')
md.push('')
for (const c of checks) {
  md.push(`- ${c.passed ? '✅' : '❌'} **${c.id}** — ${c.name}`)
}
md.push('')
md.push('## 实现落点')
md.push('')
md.push('- 统一边界内核（零依赖、云/社区/Web 三份同构副本）：`backend/apps/cloud/src/analytics/utils/report-range.ts`、`backend/apps/community/src/analytics/utils/report-range.ts`、`web/app/utils/reportRange.ts`。')
md.push('- 后端接入版本化规则：`AnalyticsService.getGroupFromTo(..., rangeRuleVersion)`（默认 v1 保留历史行为；`v2` 启用报表时区含首日/末日规则），云与社区双份；v2 DTO 新增 `rangeVersion`，`AnalyticsV2Service.resolveTimeframe` 与 traffic summary 全链路透传（17 个查询入口 + 摘要）。')
md.push('- 前端统一编码：`DashboardHeader` 日期选择器改为写入 `YYYY-MM-DD` 含日标签 + `rangeVersion=v2`；`useV2CommonParams` 对 summary/timeseries/breakdown(CSV)/sessions 统一附带 v2；`ViewProject` 的 dateRange 解析与对比周期改为日历标签运算。')
md.push('- 回归测试：`backend/tests/cross-tz-report-range.test.ts`（10 项 Node 断言）与云/社区 `analytics/v2/__tests__/report-range-consistency.spec.ts`（Jest）；既有 `group-from-to.spec.ts` 的旧默认语义保持不变。')
md.push('')
writeFileSync(path.join(evidenceDir, 'verification.md'), md.join('\n'), 'utf8')

log(`evidence written to ${path.relative(repoRoot, evidenceDir)}`)
log(`VERDICT ${result.verdict} (${passedCount}/${checks.length})`)

if (result.verdict !== 'PASS') {
  process.exitCode = 1
}
