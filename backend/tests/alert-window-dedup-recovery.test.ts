import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ALERT_INCIDENT_STATUS,
  ALERT_NOTIFICATION_KIND,
  AlertWindowLifecycleEngine,
  InMemoryAlertLifecycleStore,
  alignMetricWindow,
  reduceAlertEvents,
  stableRuleFingerprint,
  type AlertChannelSnapshot,
  type AlertObservation,
  type NotificationSender,
} from '../apps/cloud/src/alert/lifecycle/alert-window-lifecycle.ts'

const ALERT_ID = '11111111-1111-4111-8111-111111111111'
const CHANNEL: AlertChannelSnapshot = {
  id: 'channel-webhook-1',
  type: 'webhook',
  name: 'Ops Webhook',
  recipient: 'https://hooks.example.test/alerts',
}

const inbox: Array<{
  kind: string
  incidentId: string
  channelId: string | null
  subject: string
  body: string
}> = []

const sender: NotificationSender = {
  async send(record, message) {
    inbox.push({
      kind: record.kind,
      incidentId: record.incidentId,
      channelId: record.channelId,
      subject: message.subject,
      body: message.body,
    })
    return { status: 'sent', providerMessageId: `msg-${inbox.length}` }
  },
}

const createIdFactory = (label: string) => {
  let sequence = 0
  return (prefix: string) => `${prefix}-${label}-${++sequence}`
}

const makeObservation = (
  overrides: Partial<AlertObservation> = {},
): AlertObservation => ({
  alertId: ALERT_ID,
  abnormal: true,
  rule: {
    id: ALERT_ID,
    version: 1,
    metric: 'page_views',
    condition: 'greater_than',
    value: 100,
    timeWindow: 'last_15_minutes',
    fingerprint: 'fp-v1',
  },
  window: {
    key: '2026-12-07T04:00:00.000Z/900s',
    startAt: Date.parse('2026-12-07T04:00:00.000Z'),
    endAt: Date.parse('2026-12-07T04:15:00.000Z'),
    durationSeconds: 900,
  },
  value: 128,
  occurredAt: Date.parse('2026-12-07T04:01:00.000Z'),
  sequence: 1,
  source: 'scan',
  channels: [CHANNEL],
  ...overrides,
})

test('two scans in the same metric window and rule version open one incident and one trigger notification', async () => {
  inbox.length = 0
  const store = new InMemoryAlertLifecycleStore()
  const engine = new AlertWindowLifecycleEngine(store, {
    now: () => Date.parse('2026-12-07T04:02:00.000Z'),
    idFactory: createIdFactory('dedup'),
  })

  const first = await engine.recordObservation(
    makeObservation({ occurredAt: 1000, sequence: 1 }),
  )
  assert.equal(first.action, 'opened')
  assert.equal(first.incident?.triggerCount, 1)

  const firstNotifications = await engine.dispatchNotifications({
    incident: first.incident!,
    kind: ALERT_NOTIFICATION_KIND.TRIGGER,
    channels: [CHANNEL],
    render: () => ({ subject: 'Alert triggered', body: 'page views 128' }),
    sender,
  })
  assert.equal(firstNotifications.length, 1)

  const second = await engine.recordObservation(
    makeObservation({
      value: 131,
      occurredAt: 2000,
      sequence: 2,
    }),
  )
  assert.equal(second.action, 'repeated')
  assert.equal(second.incident?.id, first.incident?.id)
  assert.equal(second.incident?.triggerCount, 2)

  // Re-dispatching the same transition is idempotent because the dedupe key
  // is incident + kind + channel.
  const duplicateDispatch = await engine.dispatchNotifications({
    incident: second.incident!,
    kind: ALERT_NOTIFICATION_KIND.TRIGGER,
    channels: [CHANNEL],
    render: () => ({ subject: 'Alert triggered', body: 'must not be sent' }),
    sender,
  })
  assert.equal(duplicateDispatch.length, 1)

  const notifications = await store.listNotifications({ alertId: ALERT_ID })
  const triggerRecords = notifications.filter(
    (item) => item.kind === ALERT_NOTIFICATION_KIND.TRIGGER,
  )
  assert.equal(triggerRecords.length, 1)
  assert.equal(inbox.length, 1)
  assert.equal(triggerRecords[0].status, 'sent')
})

test('acknowledgement does not close the incident or suppress the next window anomaly', async () => {
  inbox.length = 0
  const store = new InMemoryAlertLifecycleStore()
  const engine = new AlertWindowLifecycleEngine(store, {
    now: () => Date.parse('2026-12-07T04:10:00.000Z'),
    idFactory: createIdFactory('ack'),
  })

  const trigger = await engine.recordObservation(
    makeObservation({ occurredAt: 1000, sequence: 1 }),
  )
  await engine.dispatchNotifications({
    incident: trigger.incident!,
    kind: ALERT_NOTIFICATION_KIND.TRIGGER,
    channels: [CHANNEL],
    render: () => ({ subject: 'Trigger W1', body: 'W1 abnormal' }),
    sender,
  })

  const acknowledged = await engine.acknowledgeIncident(
    trigger.incident!.id,
    'user-42',
    3000,
  )
  assert.equal(acknowledged.status, ALERT_INCIDENT_STATUS.ACKNOWLEDGED)
  assert.equal(acknowledged.acknowledgedBy, 'user-42')
  assert.equal(acknowledged.recoveredAt, null)

  const sameWindowRepeat = await engine.recordObservation(
    makeObservation({ occurredAt: 4000, sequence: 3, value: 140 }),
  )
  assert.equal(sameWindowRepeat.action, 'repeated')
  assert.equal(sameWindowRepeat.incident?.status, 'acknowledged')

  const recovery = await engine.recordObservation(
    makeObservation({
      abnormal: false,
      value: 12,
      occurredAt: 5000,
      sequence: 4,
    }),
  )
  assert.equal(recovery.action, 'recovered')
  assert.equal(recovery.incident?.status, ALERT_INCIDENT_STATUS.RECOVERED)

  await engine.dispatchNotifications({
    incident: recovery.incident!,
    kind: ALERT_NOTIFICATION_KIND.RECOVERY,
    channels: [CHANNEL],
    render: () => ({ subject: 'Alert recovered', body: 'W1 recovered' }),
    sender,
  })

  const nextWindow = alignMetricWindow(
    Date.parse('2026-12-07T04:20:00.000Z'),
    900,
  )
  const nextTrigger = await engine.recordObservation(
    makeObservation({
      window: nextWindow,
      value: 205,
      occurredAt: Date.parse('2026-12-07T04:21:00.000Z'),
      sequence: 5,
    }),
  )
  assert.equal(nextTrigger.action, 'opened')
  assert.notEqual(nextTrigger.incident?.id, trigger.incident?.id)

  await engine.dispatchNotifications({
    incident: nextTrigger.incident!,
    kind: ALERT_NOTIFICATION_KIND.TRIGGER,
    channels: [CHANNEL],
    render: () => ({ subject: 'Trigger W2', body: 'W2 abnormal after ack' }),
    sender,
  })

  const incidents = [...store.incidents.values()]
  assert.equal(incidents.length, 2)
  assert.equal(incidents[0].status, ALERT_INCIDENT_STATUS.RECOVERED)
  assert.equal(incidents[1].status, ALERT_INCIDENT_STATUS.TRIGGERED)
  assert.equal(inbox.filter((item) => item.kind === 'trigger').length, 2)
  assert.equal(inbox.filter((item) => item.kind === 'recovery').length, 1)

  const triggerRecord = (
    await store.listNotifications({ incidentId: trigger.incident!.id })
  ).find((item) => item.kind === 'trigger')!
  assert.ok(triggerRecord.closedAt !== null)
})

test('late recovery for an old rule version is keyed separately from the revised active incident', async () => {
  const store = new InMemoryAlertLifecycleStore()
  const engine = new AlertWindowLifecycleEngine(store, {
    now: () => 10_000,
    idFactory: createIdFactory('version'),
  })

  const oldWindow = alignMetricWindow(1_000, 900)
  const oldTrigger = await engine.recordObservation(
    makeObservation({
      rule: { ...makeObservation({ abnormal: true }).rule, version: 1 },
      window: oldWindow,
      occurredAt: 1000,
      sequence: 1,
    }),
  )
  assert.equal(oldTrigger.action, 'opened')

  await engine.recordRuleRevision({
    alertId: ALERT_ID,
    previousVersion: 1,
    nextRule: {
      ...makeObservation({ abnormal: true }).rule,
      version: 2,
      value: 200,
      fingerprint: stableRuleFingerprint({
        ...makeObservation({ abnormal: true }).rule,
        version: 2,
        value: 200,
      }),
    },
    occurredAt: 2000,
  })

  const newWindow = alignMetricWindow(3_000, 900)
  const newTrigger = await engine.recordObservation(
    makeObservation({
      rule: {
        ...makeObservation({ abnormal: true }).rule,
        version: 2,
        value: 200,
      },
      window: newWindow,
      value: 240,
      occurredAt: 3000,
      sequence: 2,
    }),
  )
  assert.equal(newTrigger.action, 'opened')
  assert.equal(newTrigger.incident?.ruleVersion, 2)

  // Delayed recovery event carrying the old version/window arrives after revision.
  const lateOldRecovery = await engine.recordObservation(
    makeObservation({
      abnormal: false,
      rule: { ...makeObservation({ abnormal: false }).rule, version: 1 },
      window: oldWindow,
      value: 5,
      occurredAt: 4000,
      sequence: 3,
    }),
  )
  assert.equal(lateOldRecovery.action, 'recovered')
  assert.equal(lateOldRecovery.incident?.id, oldTrigger.incident?.id)

  const current = await store.findIncident(newTrigger.incident!.id)
  assert.equal(current?.status, ALERT_INCIDENT_STATUS.TRIGGERED)

  const newRecovery = await engine.recordObservation(
    makeObservation({
      abnormal: false,
      rule: {
        ...makeObservation({ abnormal: false }).rule,
        version: 2,
        value: 200,
      },
      window: newWindow,
      value: 8,
      occurredAt: 5000,
      sequence: 4,
    }),
  )
  assert.equal(newRecovery.action, 'recovered')
  assert.equal(newRecovery.incident?.id, newTrigger.incident?.id)

  const finalIncidents = [...store.incidents.values()]
  assert.deepEqual(
    finalIncidents.map((item) => [item.ruleVersion, item.status]),
    [
      [1, ALERT_INCIDENT_STATUS.RECOVERED],
      [2, ALERT_INCIDENT_STATUS.RECOVERED],
    ],
  )
})

test('event log converges trigger/repeat/ack/recovery in event order', () => {
  const events = [
    {
      id: 'e3',
      alertId: ALERT_ID,
      incidentId: 'inc-order',
      type: 'recovery' as const,
      ruleVersion: 1,
      windowKey: 'w1',
      sequence: 3,
      occurredAt: 300,
      receivedAt: 999,
      payload: { value: 1 },
    },
    {
      id: 'e1',
      alertId: ALERT_ID,
      incidentId: 'inc-order',
      type: 'trigger' as const,
      ruleVersion: 1,
      windowKey: 'w1',
      sequence: 1,
      occurredAt: 100,
      receivedAt: 1,
      payload: { value: 100 },
    },
    {
      id: 'e2',
      alertId: ALERT_ID,
      incidentId: 'inc-order',
      type: 'repeat' as const,
      ruleVersion: 1,
      windowKey: 'w1',
      sequence: 2,
      occurredAt: 200,
      receivedAt: 2,
      payload: { value: 120 },
    },
  ]

  const incidents = reduceAlertEvents(events)
  const incident = incidents.get('inc-order')!
  assert.equal(incident.status, ALERT_INCIDENT_STATUS.RECOVERED)
  assert.equal(incident.triggerCount, 2)
  assert.equal(incident.recoveredAt, 300)
})
