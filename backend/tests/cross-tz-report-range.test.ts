import test from 'node:test'
import assert from 'node:assert/strict'

import {
  resolveReportRange,
  enumerateDays,
  addDaysYmd,
  localDayLabel,
  buildCustomRangeQuery,
  REPORT_RANGE_RULE_VERSION,
} from '../apps/cloud/src/analytics/utils/report-range.ts'
import {
  resolveReportRange as resolveCommunity,
} from '../apps/community/src/analytics/utils/report-range.ts'
import {
  resolveReportRange as resolveWeb,
} from '../../web/app/utils/reportRange.ts'

const week = { from: '2026-12-01', to: '2026-12-07' }

test('rule version is the unified v2 contract', () => {
  assert.equal(REPORT_RANGE_RULE_VERSION, 2)
  const r = resolveReportRange({ ...week, timezone: 'Asia/Shanghai' })
  assert.equal(r.ruleVersion, 2)
  assert.equal(r.kind, 'inclusive-days-tz-v2')
})

test('single identical day keeps the original whole-day-in-timezone behaviour', () => {
  // Europe/Rome is UTC+2 in July — the exact values locked by
  // group-from-to.spec.ts for the legacy single-day branch.
  const rome = resolveReportRange({
    from: '2026-07-12',
    to: '2026-07-12',
    timezone: 'Europe/Rome',
  })
  assert.equal(rome.kind, 'single-day-tz')
  assert.equal(rome.groupFromUTC, '2026-07-11 22:00:00')
  assert.equal(rome.groupToUTC, '2026-07-12 21:59:59')
  assert.equal(rome.groupFrom, '2026-07-12 00:00:00')
  assert.equal(rome.groupTo, '2026-07-12 23:59:59')

  const sh = resolveReportRange({
    from: '2026-12-07',
    to: '2026-12-07',
    timezone: 'Asia/Shanghai',
  })
  assert.equal(sh.groupFromUTC, '2026-12-06 16:00:00')
  assert.equal(sh.groupToUTC, '2026-12-07 15:59:59')
})

test('v2 weekly range is inclusive whole days in the report timezone (Shanghai)', () => {
  const r = resolveReportRange({ ...week, timezone: 'Asia/Shanghai' })
  assert.equal(r.startDay, '2026-12-01')
  assert.equal(r.endDay, '2026-12-07')
  assert.equal(r.groupFromUTC, '2026-11-30 16:00:00')
  assert.equal(r.groupToUTC, '2026-12-07 15:59:59')
  assert.deepEqual(enumerateDays(r.startDay!, r.endDay!), [
    '2026-12-01',
    '2026-12-02',
    '2026-12-03',
    '2026-12-04',
    '2026-12-05',
    '2026-12-06',
    '2026-12-07',
  ])
})

test('v2 weekly range in a behind-UTC browser/project zone (New York EST)', () => {
  const r = resolveReportRange({ ...week, timezone: 'America/New_York' })
  assert.equal(r.groupFromUTC, '2026-12-01 05:00:00')
  assert.equal(r.groupToUTC, '2026-12-08 04:59:59')
  // The chart axis wall labels stay on the selected calendar week.
  assert.equal(r.groupFrom, '2026-12-01 00:00:00')
  assert.equal(r.groupTo, '2026-12-07 23:59:59')
})

test('DST transition weeks keep correct offsets', () => {
  // US fall-back happened on 2026-11-01; the week of Nov 2..8 is EST (-5).
  const ny = resolveReportRange({
    from: '2026-11-02',
    to: '2026-11-08',
    timezone: 'America/New_York',
  })
  assert.equal(ny.groupFromUTC, '2026-11-02 05:00:00')
  assert.equal(ny.groupToUTC, '2026-11-09 04:59:59')

  // Europe/Berlin fall-back 2026-10-25; week Oct 26..Nov 1 is CET (+1).
  const berlin = resolveReportRange({
    from: '2026-10-26',
    to: '2026-11-01',
    timezone: 'Europe/Berlin',
  })
  assert.equal(berlin.groupFromUTC, '2026-10-25 23:00:00')
  assert.equal(berlin.groupToUTC, '2026-11-01 22:59:59')
})

test('full ISO timestamps keep exact instants (legacy picker links)', () => {
  const r = resolveReportRange({
    from: '2026-07-14T22:00:00.000Z',
    to: '2026-07-15T21:59:59.999Z',
    timezone: 'Europe/Rome',
  })
  assert.equal(r.kind, 'exact-instant')
  assert.equal(r.groupFromUTC, '2026-07-14 22:00:00')
  assert.equal(r.groupToUTC, '2026-07-15 21:59:59')
})

test('v1 rule reproduces the legacy UTC-date bucket expansion', () => {
  const day = resolveReportRange({
    from: '2026-07-10',
    to: '2026-07-12',
    timezone: 'Europe/Rome',
    ruleVersion: 'v1',
    timeBucket: 'day',
  })
  assert.equal(day.kind, 'legacy-date-days-utc-v1')
  assert.equal(day.groupFromUTC, '2026-07-10 00:00:00')
  assert.equal(day.groupToUTC, '2026-07-12 23:59:59')

  const hour = resolveReportRange({
    from: '2026-07-10',
    to: '2026-07-11',
    timezone: 'Europe/Rome',
    ruleVersion: 'v1',
    timeBucket: 'hour',
  })
  // Legacy hour rounding of a midnight upper bound only covers the first
  // hour of the end date — the quirk the v2 inclusive-day rule removes.
  assert.equal(hour.groupFromUTC, '2026-07-10 00:00:00')
  assert.equal(hour.groupToUTC, '2026-07-11 00:59:59')
})

test('missing or invalid timezone falls back to the legacy Etc/GMT (UTC) setting', () => {
  for (const tz of [undefined, null, '', 'Mars/Olympus']) {
    const r = resolveReportRange({ ...week, timezone: tz })
    assert.equal(r.timezone, 'Etc/GMT')
    assert.equal(r.groupFromUTC, '2026-12-01 00:00:00')
    assert.equal(r.groupToUTC, '2026-12-07 23:59:59')
  }
})

test('cloud, community and web kernel copies resolve identically', () => {
  const zones = ['UTC', 'Etc/GMT', 'Asia/Shanghai', 'America/New_York', 'Europe/Berlin', 'Asia/Kathmandu']
  const ranges = [
    { from: '2026-12-01', to: '2026-12-07' },
    { from: '2026-07-12', to: '2026-07-12' },
    { from: '2026-10-26', to: '2026-11-01' },
  ]
  for (const timezone of zones) {
    for (const range of ranges) {
      const opts = { ...range, timezone }
      const a = resolveReportRange(opts)
      const b = resolveCommunity(opts)
      const c = resolveWeb(opts)
      assert.deepEqual(
        { ...a },
        { ...b },
        `cloud/community mismatch for ${timezone} ${range.from}..${range.to}`,
      )
      assert.deepEqual(
        { ...a },
        { ...c },
        `cloud/web mismatch for ${timezone} ${range.from}..${range.to}`,
      )
    }
  }
})

test('URL query builder and local day labels agree with the picker contract', () => {
  const picked = [
    new Date(2026, 11, 1, 0, 0, 0),
    new Date(2026, 11, 7, 23, 59, 59, 999),
  ]
  assert.equal(localDayLabel(picked[0]), '2026-12-01')
  assert.equal(localDayLabel(picked[1]), '2026-12-07')
  assert.deepEqual(
    buildCustomRangeQuery({ startDay: localDayLabel(picked[0]), endDay: localDayLabel(picked[1]) }),
    { from: '2026-12-01', to: '2026-12-07', rangeVersion: 'v2' },
  )
  assert.equal(addDaysYmd('2026-12-01', -1), '2026-11-30')
  assert.equal(addDaysYmd('2026-12-31', 1), '2027-01-01')
})
