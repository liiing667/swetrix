import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildFunnelIdentityExpression,
  evaluateWindowFunnelLevel,
  getCanonicalFunnelIdentity,
  summarizeFunnelReach,
} from '../apps/community/src/analytics/utils/funnel-identity.ts'

const steps = ['/landing', '/pricing', '/login', '/app/dashboard']
const t0 = Date.UTC(2026, 11, 6, 23, 50)
const at = (minutes) => new Date(t0 + minutes * 60_000).toISOString()

const events = [
  {
    psid: '1',
    profileId: 'anon_a',
    aliasUserProfileId: 'usr_a',
    value: '/landing',
    created: at(0),
    ordinal: 1,
  },
  {
    psid: '1',
    profileId: 'anon_a',
    aliasUserProfileId: 'usr_a',
    value: '/pricing',
    created: at(2),
    ordinal: 2,
  },
  {
    psid: '1',
    profileId: 'anon_a',
    aliasUserProfileId: 'usr_a',
    value: '/login',
    created: at(15),
    ordinal: 3,
  },
  {
    psid: '2',
    profileId: 'usr_a',
    value: '/landing',
    created: at(17),
    ordinal: 4,
  },
  {
    psid: '2',
    profileId: 'usr_a',
    value: '/app/dashboard',
    created: at(18),
    ordinal: 5,
  },
  {
    psid: '3',
    profileId: 'anon_b',
    value: '/landing',
    created: at(1),
    ordinal: 1,
  },
  {
    psid: '3',
    profileId: 'anon_b',
    value: '/pricing',
    created: at(3),
    ordinal: 2,
  },
]

test('SQL identity expression merges only explicit alias or usr profile', () => {
  const sql = buildFunnelIdentityExpression('e', 'pam', 'usr_')
  assert.match(sql, /nullIf\(pam\.userProfileId, ''\)/)
  assert.match(sql, /startsWith\(ifNull\(e\.profileId, ''\), 'usr_'\)/)
  assert.match(sql, /concat\('session:', toString\(e\.psid\)\)/)

  assert.equal(getCanonicalFunnelIdentity(events[0]), 'usr_a')
  assert.equal(getCanonicalFunnelIdentity(events[3]), 'usr_a')
  assert.equal(getCanonicalFunnelIdentity(events[5]), 'session:3')
})

test('merged identity keeps anonymous stage and counts one conversion across psids', () => {
  assert.deepEqual(summarizeFunnelReach(events, steps), [2, 2, 1, 1])
  const alice = events.filter(
    (event) => getCanonicalFunnelIdentity(event) === 'usr_a',
  )
  assert.equal(evaluateWindowFunnelLevel(alice, steps), 4)
})

test('legacy psid grouping loses the cross-visit final conversion', () => {
  const legacy = events.map((event) => ({
    ...event,
    profileId: null,
    aliasUserProfileId: null,
  }))
  assert.deepEqual(summarizeFunnelReach(legacy, steps), [3, 2, 1, 0])
})

test('unlinked anonymous visitors on shared identifiers are not profile-merged', () => {
  const sharedDeviceA = {
    psid: '9',
    profileId: 'anon_shared',
    value: '/landing',
    created: at(0),
  }
  const sharedDeviceB = {
    psid: '9',
    profileId: 'anon_shared',
    value: '/pricing',
    created: at(1),
  }
  const another = {
    psid: '10',
    profileId: 'anon_other',
    value: '/landing',
    created: at(2),
  }

  assert.equal(getCanonicalFunnelIdentity(sharedDeviceA), 'session:9')
  assert.equal(getCanonicalFunnelIdentity(sharedDeviceB), 'session:9')
  assert.equal(getCanonicalFunnelIdentity(another), 'session:10')
  assert.deepEqual(
    summarizeFunnelReach([sharedDeviceA, sharedDeviceB, another], steps),
    [2, 1, 0, 0],
  )
})
