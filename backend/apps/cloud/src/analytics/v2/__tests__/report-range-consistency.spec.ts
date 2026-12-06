import { AnalyticsService } from '../../analytics.service'
import { TimeBucketType } from '../../dto/getData.dto'

// getGroupFromTo does not touch `this`, so it can be exercised without
// instantiating the Nest DI graph (same pattern as group-from-to.spec.ts).
const getGroupFromTo = AnalyticsService.prototype.getGroupFromTo.bind(
  null as unknown as AnalyticsService,
)

describe('getGroupFromTo cross-timezone report range consistency', () => {
  it('uses the v2 inclusive-day rule in the report timezone when requested', () => {
    const result = getGroupFromTo(
      '2026-12-01',
      '2026-12-07',
      TimeBucketType.DAY,
      undefined as unknown as string,
      'Asia/Shanghai',
      undefined,
      false,
      undefined,
      'v2',
    )

    expect(result.groupFromUTC).toBe('2026-11-30 16:00:00')
    expect(result.groupToUTC).toBe('2026-12-07 15:59:59')
    // Chart axis wall bounds stay on the selected calendar week.
    expect(result.groupFrom).toBe('2026-12-01 00:00:00')
    expect(result.groupTo).toBe('2026-12-07 23:59:59')
  })

  it('keeps the legacy UTC-date expansion when no rule version is given', () => {
    const result = getGroupFromTo(
      '2026-07-10',
      '2026-07-12',
      TimeBucketType.DAY,
      undefined as unknown as string,
      'Europe/Rome',
      undefined,
      false,
    )

    expect(result.groupFromUTC).toBe('2026-07-10 00:00:00')
    expect(result.groupToUTC).toBe('2026-07-12 23:59:59')
  })

  it('keeps the single-day whole-day timezone behaviour under v2', () => {
    const result = getGroupFromTo(
      '2026-07-12',
      '2026-07-12',
      TimeBucketType.HOUR,
      undefined as unknown as string,
      'Europe/Rome',
      undefined,
      false,
      undefined,
      'v2',
    )

    expect(result.groupFromUTC).toBe('2026-07-11 22:00:00')
    expect(result.groupToUTC).toBe('2026-07-12 21:59:59')
  })

  it('keeps exact instants for full timestamps under v2', () => {
    const result = getGroupFromTo(
      '2026-07-14T22:00:00.000Z',
      '2026-07-15T21:59:59.999Z',
      TimeBucketType.DAY,
      undefined as unknown as string,
      'Europe/Rome',
      undefined,
      false,
      undefined,
      'v2',
    )

    expect(result.groupFromUTC).toBe('2026-07-14 22:00:00')
    expect(result.groupToUTC).toBe('2026-07-15 21:59:59')
  })
})
