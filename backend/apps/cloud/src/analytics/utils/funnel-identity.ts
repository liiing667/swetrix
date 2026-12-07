/**
 * Canonical identity used by funnel queries.
 *
 * The expression is shared by the funnel aggregate, funnel session list and
 * verification flow so the dashboard, drawer and public share API cannot
 * diverge.
 *
 * Merge rules are intentionally explicit:
 *  1. An anonymous profile with a profile_aliases row is attributed to the
 *     identified profile created by POST /log/identify.
 *  2. An event already carrying a `usr_` profile is grouped by that profile.
 *  3. Every other anonymous event remains scoped to its daily `psid`. We do
 *     not merge unrelated anonymous profiles just because their hash/UA/IP
 *     coincides on a shared device or NAT.
 *
 * The original anonymous profileId is never rewritten in events or exports;
 * this only changes the query-time grouping key.
 */
export const FUNNEL_IDENTITY_USER_PREFIX = 'usr_'

export type FunnelIdentityRawEvent = {
  psid: string | number | null | undefined
  profileId?: string | null
  aliasUserProfileId?: string | null
}

export function buildFunnelIdentityExpression(
  eventAlias = 'e',
  aliasMapAlias = 'profile_alias_map',
  userProfilePrefix = FUNNEL_IDENTITY_USER_PREFIX,
): string {
  return `coalesce(
    nullIf(${aliasMapAlias}.userProfileId, ''),
    if(
      startsWith(ifNull(${eventAlias}.profileId, ''), '${userProfilePrefix}'),
      ${eventAlias}.profileId,
      ''
    ),
    concat('session:', toString(${eventAlias}.psid))
  )`
}

/**
 * JavaScript mirror of buildFunnelIdentityExpression for offline flow
 * verification. Keep the precedence and prefix check in sync with the SQL.
 */
export function getCanonicalFunnelIdentity(
  event: FunnelIdentityRawEvent,
  userProfilePrefix = FUNNEL_IDENTITY_USER_PREFIX,
): string {
  const linkedUserProfileId = event.aliasUserProfileId?.trim()

  if (linkedUserProfileId) {
    return linkedUserProfileId
  }

  const profileId = event.profileId?.trim() ?? ''
  if (profileId.startsWith(userProfilePrefix)) {
    return profileId
  }

  return `session:${String(event.psid ?? '')}`
}

export type FunnelSequenceEvent = FunnelIdentityRawEvent & {
  value: string
  created: string | number | Date
  ordinal?: number
}

/**
 * Small deterministic equivalent of ClickHouse windowFunnel(86400) for the
 * offline acceptance script. It advances only through the supplied ordered
 * steps and keeps the first-step timestamp as the window anchor.
 */
export function evaluateWindowFunnelLevel(
  events: FunnelSequenceEvent[],
  steps: string[],
  windowSeconds = 86400,
): number {
  const sorted = [...events].sort((a, b) => {
    const aTime = new Date(a.created).getTime()
    const bTime = new Date(b.created).getTime()
    if (aTime !== bTime) return aTime - bTime
    return (a.ordinal ?? 0) - (b.ordinal ?? 0)
  })

  let level = 0
  let firstStepAt: number | null = null

  for (const event of sorted) {
    const nextStep = steps[level]
    if (!nextStep || event.value !== nextStep) {
      continue
    }

    const eventAt = new Date(event.created).getTime()
    if (level === 0) {
      firstStepAt = eventAt
    } else if (
      firstStepAt !== null &&
      eventAt - firstStepAt > windowSeconds * 1000
    ) {
      continue
    }

    level += 1
    if (level === steps.length) {
      break
    }
  }

  return level
}

export function summarizeFunnelReach(
  events: FunnelSequenceEvent[],
  steps: string[],
  windowSeconds = 86400,
): number[] {
  const byIdentity = new Map<string, FunnelSequenceEvent[]>()

  for (const event of events) {
    const identity = getCanonicalFunnelIdentity(event)
    const group = byIdentity.get(identity) ?? []
    group.push(event)
    byIdentity.set(identity, group)
  }

  const levels = [...byIdentity.values()].map((group) =>
    evaluateWindowFunnelLevel(group, steps, windowSeconds),
  )

  return steps.map(
    (_, index) => levels.filter((level) => level >= index + 1).length,
  )
}
