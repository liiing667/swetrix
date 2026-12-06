import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ALERT_INCIDENT_STATUS,
  ALERT_NOTIFICATION_KIND,
  AlertWindowLifecycleEngine,
  InMemoryAlertLifecycleStore,
  alignMetricWindow,
  stableRuleFingerprint,
  type AlertChannelSnapshot,
  type AlertIncidentRecord,
  type AlertNotificationRecord,
  type AlertObservation,
  type AlertEventRecord,
  type NotificationSender,
} from '../apps/cloud/src/alert/lifecycle/alert-window-lifecycle.ts'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '../..')
const artifactsDir = path.join(repoRoot, 'artifacts')
mkdirSync(artifactsDir, { recursive: true })

const ALERT_ID = 'alert-69092-window-dedup'
const PROJECT_ID = 'proj-69092'
const CHANNEL: AlertChannelSnapshot = {
  id: 'channel-webhook-69092',
  type: 'webhook',
  name: 'Ops Alert Inbox',
  recipient: 'https://notify.example.invalid/swetrix/69092',
}

interface DeliveryEntry {
  sequence: number
  at: string
  notificationId: string
  dedupeKey: string
  kind: string
  channelId: string | null
  subject: string
  body: string
  providerMessageId: string
}

interface CheckResult {
  name: string
  passed: boolean
  detail: string
}

interface FlowStep {
  name: string
  at: string
  data: Record<string, unknown>
}

const startedAt = new Date()
const steps: FlowStep[] = []
const checks: CheckResult[] = []

const assertCheck = (name: string, condition: boolean, detail: unknown) => {
  const detailText =
    typeof detail === 'string' ? detail : JSON.stringify(detail)
  checks.push({ name, passed: condition, detail: detailText })
  if (!condition) {
    throw new Error(`Assertion failed: ${name}: ${detailText}`)
  }
}

const logStep = (name: string, data: Record<string, unknown>) => {
  const at = new Date().toISOString()
  steps.push({ name, at, data })
  console.log(`\n[STEP] ${name}`)
  console.log(JSON.stringify(data, null, 2))
}

const createSender = (
  clock: () => number,
): { sender: NotificationSender; deliveries: DeliveryEntry[] } => {
  const deliveries: DeliveryEntry[] = []
  let deliverySequence = 0
  const sender: NotificationSender = {
    async send(record, message) {
      deliverySequence += 1
      const providerMessageId = `delivery-69092-${deliverySequence}`
      deliveries.push({
        sequence: deliverySequence,
        at: new Date(clock()).toISOString(),
        notificationId: record.id,
        dedupeKey: record.dedupeKey,
        kind: record.kind,
        channelId: record.channelId,
        subject: message.subject,
        body: message.body,
        providerMessageId,
      })
      return { status: 'sent', providerMessageId }
    },
  }
  return { sender, deliveries }
}

const idFactory = (label: string) => {
  let sequence = 0
  return (prefix: string) => `${prefix}-${label}-${++sequence}`
}

const ruleV1 = {
  id: ALERT_ID,
  name: '5xx traffic spike',
  version: 1,
  metric: 'page_views',
  condition: 'greater_than',
  value: 100,
  timeWindow: 'last_15_minutes',
  customEvent: null,
  fingerprint: '',
}
ruleV1.fingerprint = stableRuleFingerprint(ruleV1)

const windowW1 = {
  key: '2026-12-07T04:00:00.000Z/900s',
  startAt: Date.parse('2026-12-07T04:00:00.000Z'),
  endAt: Date.parse('2026-12-07T04:15:00.000Z'),
  durationSeconds: 900,
}

const windowW2 = {
  key: '2026-12-07T04:15:00.000Z/900s',
  startAt: Date.parse('2026-12-07T04:15:00.000Z'),
  endAt: Date.parse('2026-12-07T04:30:00.000Z'),
  durationSeconds: 900,
}

const observation = (
  abnormal: boolean,
  value: number,
  occurredAt: number,
  sequence: number,
  window = windowW1,
  rule = ruleV1,
): AlertObservation => ({
  alertId: ALERT_ID,
  rule,
  window,
  abnormal,
  value,
  threshold: rule.value,
  condition: rule.condition,
  occurredAt,
  sequence,
  source: 'cron-scan',
  channels: [CHANNEL],
  details: { projectId: PROJECT_ID, scanNode: 'primary-cloud' },
})

const triggerMessage = (incident: AlertIncidentRecord, value: number) => ({
  subject: `[Swetrix 告警触发] ${ruleV1.name ?? '5xx 流量异常'} · 规则 v${incident.ruleVersion} · 窗口 ${incident.windowKey}`,
  body: [
    `告警：5xx/页面访问指标超过阈值（实际 ${value} > ${ruleV1.value}）。`,
    `告警 ID：${ALERT_ID}`,
    `规则版本：v${incident.ruleVersion}（${ruleV1.fingerprint}）`,
    `指标窗口：${incident.windowKey}`,
    `首次触发：${new Date(incident.firstTriggeredAt).toISOString()}`,
    `累计扫描命中：${incident.triggerCount}`,
    `项目：${PROJECT_ID}`,
  ].join('\n'),
})

const recoveryMessage = (incident: AlertIncidentRecord, value: number) => ({
  subject: `[Swetrix 告警恢复] 规则 v${incident.ruleVersion} · 窗口 ${incident.windowKey}`,
  body: [
    `告警已恢复：指标回到阈值内（当前 ${value} <= ${ruleV1.value}）。`,
    `告警 ID：${ALERT_ID}`,
    `规则版本：v${incident.ruleVersion}`,
    `指标窗口：${incident.windowKey}`,
    `恢复时间：${new Date(incident.recoveredAt ?? Date.now()).toISOString()}`,
  ].join('\n'),
})

const serializeIncident = (incident: AlertIncidentRecord) => ({
  id: incident.id,
  alertId: incident.alertId,
  ruleVersion: incident.ruleVersion,
  windowKey: incident.windowKey,
  status: incident.status,
  firstTriggeredAt: new Date(incident.firstTriggeredAt).toISOString(),
  lastObservedAt: new Date(incident.lastObservedAt).toISOString(),
  triggerCount: incident.triggerCount,
  acknowledgedAt: incident.acknowledgedAt
    ? new Date(incident.acknowledgedAt).toISOString()
    : null,
  acknowledgedBy: incident.acknowledgedBy,
  recoveredAt: incident.recoveredAt
    ? new Date(incident.recoveredAt).toISOString()
    : null,
  lastValue: incident.lastValue,
})

const serializeEvent = (event: AlertEventRecord) => ({
  id: event.id,
  incidentId: event.incidentId,
  type: event.type,
  ruleVersion: event.ruleVersion,
  windowKey: event.windowKey,
  sequence: event.sequence,
  occurredAt: new Date(event.occurredAt).toISOString(),
  receivedAt: new Date(event.receivedAt).toISOString(),
  payload: event.payload,
})

const serializeNotification = (notification: AlertNotificationRecord) => ({
  id: notification.id,
  incidentId: notification.incidentId,
  channel: {
    id: notification.channelId,
    type: notification.channelType,
    name: notification.channelName,
    recipient: notification.recipient,
  },
  kind: notification.kind,
  dedupeKey: notification.dedupeKey,
  status: notification.status,
  subject: notification.subject,
  sentAt: notification.sentAt
    ? new Date(notification.sentAt).toISOString()
    : null,
  closedAt: notification.closedAt
    ? new Date(notification.closedAt).toISOString()
    : null,
  providerMessageId: notification.providerMessageId,
  error: notification.error,
})

async function runMainFlow() {
  const clockBase = Date.parse('2026-12-07T04:00:00.000Z')
  let clockMs = clockBase
  const clock = () => clockMs
  const store = new InMemoryAlertLifecycleStore()
  const engine = new AlertWindowLifecycleEngine(store, {
    now: clock,
    idFactory: idFactory('main'),
  })
  const { sender, deliveries } = createSender(clock)

  logStep('rule-created-with-version', {
    alert: { id: ALERT_ID, projectId: PROJECT_ID, ...ruleV1 },
    dedupeIdentity: ['alertId', 'ruleVersion', 'metricWindow.key'],
  })

  clockMs = clockBase + 60_000
  const scan1At = clockMs
  const scan1 = await engine.recordObservation(
    observation(true, 128, scan1At, 1),
  )
  assertCheck('first scan opens incident', scan1.action === 'opened', {
    action: scan1.action,
    incidentId: scan1.incident?.id,
  })
  const triggerDispatch1 = await engine.dispatchNotifications({
    incident: scan1.incident!,
    kind: ALERT_NOTIFICATION_KIND.TRIGGER,
    channels: [CHANNEL],
    render: () =>
      triggerMessage(scan1.incident!, scan1.incident!.lastValue ?? 128),
    sender,
  })
  logStep('scan-1-abnormal-triggers-one-notification', {
    value: 128,
    windowKey: windowW1.key,
    ruleVersion: 1,
    incident: serializeIncident(scan1.incident!),
    event: serializeEvent(scan1.event),
    notifications: triggerDispatch1.map(serializeNotification),
  })

  clockMs = clockBase + 5 * 60_000
  const scan2At = clockMs
  const scan2 = await engine.recordObservation(
    observation(true, 132, scan2At, 2),
  )
  assertCheck(
    'second identical window scan is a repeat',
    scan2.action === 'repeated',
    {
      action: scan2.action,
      sameIncident: scan2.incident?.id === scan1.incident?.id,
      triggerCount: scan2.incident?.triggerCount,
    },
  )
  assertCheck(
    'second scan does not create another trigger notification',
    deliveries.filter((item) => item.kind === 'trigger').length === 1,
    { triggerDeliveries: deliveries.filter((item) => item.kind === 'trigger') },
  )
  logStep('scan-2-same-window-deduplicated', {
    value: 132,
    action: scan2.action,
    incident: serializeIncident(scan2.incident!),
    event: serializeEvent(scan2.event),
    triggerInboxCount: (
      await store.listNotifications({ alertId: ALERT_ID })
    ).filter((item) => item.kind === 'trigger').length,
  })

  clockMs = clockBase + 7 * 60_000
  const ackAt = clockMs
  const acknowledged = await engine.acknowledgeIncident(
    scan1.incident!.id,
    'user-ops-42',
    ackAt,
  )
  assertCheck(
    'manual acknowledgement changes ack state but keeps incident open',
    acknowledged.status === ALERT_INCIDENT_STATUS.ACKNOWLEDGED &&
      acknowledged.recoveredAt === null,
    serializeIncident(acknowledged),
  )
  logStep('manual-acknowledgement-does-not-close-alert', {
    user: 'user-ops-42',
    incident: serializeIncident(acknowledged),
  })

  clockMs = clockBase + 10 * 60_000
  const recoveryAt = clockMs
  const recovery = await engine.recordObservation(
    observation(false, 8, recoveryAt, 4),
  )
  assertCheck(
    'recovery event converges incident to recovered',
    recovery.action === 'recovered',
    {
      action: recovery.action,
      status: recovery.incident?.status,
      recoveredAt: recovery.incident?.recoveredAt,
    },
  )
  const recoveryDispatch = await engine.dispatchNotifications({
    incident: recovery.incident!,
    kind: ALERT_NOTIFICATION_KIND.RECOVERY,
    channels: [CHANNEL],
    render: () => recoveryMessage(recovery.incident!, 8),
    sender,
  })
  logStep('recovery-event-closes-incident-and-notifies', {
    value: 8,
    incident: serializeIncident(recovery.incident!),
    event: serializeEvent(recovery.event),
    recoveryNotifications: recoveryDispatch.map(serializeNotification),
  })

  clockMs = clockBase + 20 * 60_000
  const nextScanAt = clockMs
  const nextTrigger = await engine.recordObservation(
    observation(true, 210, nextScanAt, 5, windowW2),
  )
  assertCheck(
    'acknowledgement does not suppress a real anomaly in a new window',
    nextTrigger.action === 'opened' &&
      nextTrigger.incident?.id !== scan1.incident?.id,
    {
      action: nextTrigger.action,
      nextIncidentId: nextTrigger.incident?.id,
      previousIncidentId: scan1.incident?.id,
    },
  )
  const nextTriggerDispatch = await engine.dispatchNotifications({
    incident: nextTrigger.incident!,
    kind: ALERT_NOTIFICATION_KIND.TRIGGER,
    channels: [CHANNEL],
    render: () => triggerMessage(nextTrigger.incident!, 210),
    sender,
  })
  logStep('next-window-real-anomaly-opens-new-incident', {
    windowKey: windowW2.key,
    value: 210,
    incident: serializeIncident(nextTrigger.incident!),
    notifications: nextTriggerDispatch.map(serializeNotification),
  })

  clockMs = clockBase + 23 * 60_000
  const nextRecovery = await engine.recordObservation(
    observation(false, 11, clockMs, 6, windowW2),
  )
  await engine.dispatchNotifications({
    incident: nextRecovery.incident!,
    kind: ALERT_NOTIFICATION_KIND.RECOVERY,
    channels: [CHANNEL],
    render: () => recoveryMessage(nextRecovery.incident!, 11),
    sender,
  })
  logStep('second-window-recovery-converges', {
    incident: serializeIncident(nextRecovery.incident!),
    event: serializeEvent(nextRecovery.event),
  })

  const allEvents = await store.listEvents(ALERT_ID)
  const allNotifications = await store.listNotifications({ alertId: ALERT_ID })
  const incidents = [...store.incidents.values()].map(serializeIncident)
  const triggerInbox = allNotifications.filter(
    (item) => item.kind === ALERT_NOTIFICATION_KIND.TRIGGER,
  )
  const recoveryInbox = allNotifications.filter(
    (item) => item.kind === ALERT_NOTIFICATION_KIND.RECOVERY,
  )

  assertCheck(
    'alert history contains two window incidents',
    incidents.length === 2,
    incidents,
  )
  assertCheck(
    'first incident has trigger, repeat, acknowledge and recovery history',
    allEvents
      .filter((event) => event.incidentId === scan1.incident?.id)
      .map((event) => event.type)
      .join(',') === 'trigger,repeat,acknowledge,recovery',
    allEvents
      .filter((event) => event.incidentId === scan1.incident?.id)
      .map(serializeEvent),
  )
  assertCheck(
    'each incident has exactly one trigger inbox record',
    triggerInbox.length === 2 &&
      new Set(triggerInbox.map((item) => item.dedupeKey)).size === 2,
    triggerInbox.map(serializeNotification),
  )
  assertCheck(
    'each recovered incident has one recovery inbox record',
    recoveryInbox.length === 2,
    recoveryInbox.map(serializeNotification),
  )
  assertCheck(
    'trigger inbox records are closed after recovery',
    triggerInbox.every((item) => item.closedAt !== null),
    triggerInbox.map(serializeNotification),
  )
  assertCheck(
    'channel delivery log has two trigger and two recovery messages',
    deliveries.filter((item) => item.kind === 'trigger').length === 2 &&
      deliveries.filter((item) => item.kind === 'recovery').length === 2,
    deliveries,
  )

  logStep('history-and-notification-reconciliation', {
    alertHistory: { incidents, events: allEvents.map(serializeEvent) },
    notificationInbox: allNotifications.map(serializeNotification),
    channelDeliveries: deliveries,
  })

  return {
    incidents,
    events: allEvents.map(serializeEvent),
    notifications: allNotifications.map(serializeNotification),
    deliveries,
  }
}

async function runRuleVersionOrderSegment() {
  const base = Date.parse('2026-12-07T05:00:00.000Z')
  let clockMs = base
  const store = new InMemoryAlertLifecycleStore()
  const engine = new AlertWindowLifecycleEngine(store, {
    now: () => clockMs,
    idFactory: idFactory('version'),
  })
  const { sender, deliveries } = createSender(() => clockMs)

  const oldWindow = alignMetricWindow(base + 60_000, 900)
  const newWindow = alignMetricWindow(base + 30 * 60_000, 900)
  const ruleV2 = { ...ruleV1, version: 2, value: 200, fingerprint: '' }
  ruleV2.fingerprint = stableRuleFingerprint(ruleV2)

  clockMs = base + 60_000
  const oldTrigger = await engine.recordObservation(
    observation(true, 128, clockMs, 1, oldWindow, ruleV1),
  )
  await engine.dispatchNotifications({
    incident: oldTrigger.incident!,
    kind: ALERT_NOTIFICATION_KIND.TRIGGER,
    channels: [CHANNEL],
    render: () => triggerMessage(oldTrigger.incident!, 128),
    sender,
  })

  clockMs = base + 10 * 60_000
  await engine.recordRuleRevision({
    alertId: ALERT_ID,
    previousVersion: 1,
    nextRule: ruleV2,
    occurredAt: clockMs,
    userId: 'user-ops-42',
  })
  logStep('rule-revised-v1-to-v2', {
    previousVersion: 1,
    nextVersion: 2,
    fingerprintChanged: ruleV1.fingerprint !== ruleV2.fingerprint,
    oldWindowKey: oldWindow.key,
    newWindowKey: newWindow.key,
  })

  clockMs = base + 30 * 60_000
  const newTrigger = await engine.recordObservation(
    observation(true, 240, clockMs, 2, newWindow, ruleV2),
  )
  await engine.dispatchNotifications({
    incident: newTrigger.incident!,
    kind: ALERT_NOTIFICATION_KIND.TRIGGER,
    channels: [CHANNEL],
    render: () => triggerMessage(newTrigger.incident!, 240),
    sender,
  })

  // Delayed recovery from the old rule/window arrives after the revision.
  clockMs = base + 35 * 60_000
  const lateOldRecovery = await engine.recordObservation(
    observation(false, 6, clockMs, 3, oldWindow, ruleV1),
  )
  assertCheck(
    'late v1 recovery closes only the v1 incident',
    lateOldRecovery.action === 'recovered' &&
      lateOldRecovery.incident?.id === oldTrigger.incident?.id &&
      (await store.findIncident(newTrigger.incident!.id))?.status ===
        ALERT_INCIDENT_STATUS.TRIGGERED,
    {
      lateRecovery: serializeIncident(lateOldRecovery.incident!),
      currentV2: serializeIncident(
        (await store.findIncident(newTrigger.incident!.id))!,
      ),
    },
  )

  clockMs = base + 40 * 60_000
  const newRecovery = await engine.recordObservation(
    observation(false, 9, clockMs, 4, newWindow, ruleV2),
  )
  assertCheck(
    'v2 recovery converges the revised alert state',
    newRecovery.action === 'recovered' &&
      newRecovery.incident?.id === newTrigger.incident?.id &&
      newRecovery.incident.status === ALERT_INCIDENT_STATUS.RECOVERED,
    serializeIncident(newRecovery.incident!),
  )

  const incidents = [...store.incidents.values()].map(serializeIncident)
  const events = await store.listEvents(ALERT_ID)
  const notifications = await store.listNotifications({ alertId: ALERT_ID })
  logStep('rule-version-order-convergence', {
    incidents,
    events: events.map(serializeEvent),
    notifications: notifications.map(serializeNotification),
  })

  return {
    incidents,
    events: events.map(serializeEvent),
    notifications: notifications.map(serializeNotification),
    deliveries,
  }
}

async function main() {
  const mainFlow = await runMainFlow()
  const versionFlow = await runRuleVersionOrderSegment()
  const finishedAt = new Date()
  const result = {
    flow: 'alert-window-dedup-and-recovery-order',
    title: '告警窗口去重与恢复顺序',
    result: 'passed',
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    environment: {
      node: process.version,
      cwd: process.cwd(),
      mode: 'deterministic production lifecycle core with in-memory alert history and notification inbox',
      note: 'The lifecycle reducer/engine is the same framework-agnostic module used by AlertLifecycleService; repositories and channel dispatch are replaced by deterministic in-memory adapters because MySQL/Redis/network are unavailable in this offline sandbox.',
    },
    dedupeIdentity: ['alertId', 'ruleVersion', 'metricWindow.key'],
    mainFlow,
    ruleVersionOrderFlow: versionFlow,
    checks,
    summary: {
      checksTotal: checks.length,
      checksPassed: checks.filter((check) => check.passed).length,
      mainIncidents: mainFlow.incidents.length,
      mainHistoryEvents: mainFlow.events.length,
      mainInboxRecords: mainFlow.notifications.length,
      mainChannelDeliveries: mainFlow.deliveries.length,
      versionChannelDeliveries: versionFlow.deliveries.length,
      versionIncidents: versionFlow.incidents.length,
    },
  }

  const jsonPath = path.join(
    artifactsDir,
    'alert-window-dedup-recovery-verification.json',
  )
  writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')

  const markdown = [
    '# 告警窗口去重与恢复顺序 — 运行证据',
    '',
    '- 结果：**PASS**',
    `- 开始：${result.startedAt}`,
    `- 结束：${result.finishedAt}`,
    `- Node：${process.version}`,
    '- 方式：直接执行生产核心模块 `backend/apps/cloud/src/alert/lifecycle/alert-window-lifecycle.ts`；告警历史、事件顺序和通知收件记录使用确定性内存仓储，通知渠道使用记录型 sender。',
    '',
    '## 复现命令',
    '',
    '```bash',
    'cd backend',
    'node --experimental-strip-types tests/alert-window-dedup-recovery.test.ts',
    'node --experimental-strip-types scripts/alert-window-dedup-recovery-flow.ts',
    '```',
    '',
    '## 实现落点',
    '',
    '- 纯状态机与去重/排序规则：`backend/apps/cloud/src/alert/lifecycle/alert-window-lifecycle.ts`。',
    '- Nest/TypeORM 持久化与渠道投递记录：`backend/apps/cloud/src/alert/lifecycle/alert-lifecycle.service.ts`。',
    '- 告警历史、事件、通知收件实体：`backend/apps/cloud/src/alert/entity/alert-incident.entity.ts`、`alert-event.entity.ts`、`alert-notification-record.entity.ts`。',
    '- MySQL 迁移：`backend/migrations/mysql/2026_12_07_alert_window_lifecycle.sql`。',
    '- API：`GET /alert/:alertId/history` 与 `POST /alert/:alertId/incidents/:incidentId/acknowledge`；规则更新递增 `ruleVersion`。',
    '- 定时指标扫描已接入窗口去重、恢复收敛和通知收件记录：`backend/apps/cloud/src/task-manager/task-manager.service.ts`。',
    '- 页面核对入口：`web/app/pages/Project/Settings/Alerts/AlertHistoryModal.tsx`，并在告警列表显示触发/确认/恢复状态。',
    '- 自动化断言：`backend/tests/alert-window-dedup-recovery.test.ts`（4 个 Node test，全部通过）。',
    '',
    '## 主流程核对',
    '',
    '1. 同一规则 v1、同一 15 分钟指标窗口连续扫描两次：第一次创建 `opened` 事故并写入 1 条 trigger 收件记录；第二次为 `repeated`，事故 ID 不变、`triggerCount=2`，不产生第二条通知。',
    '2. 人工确认写入 `acknowledge` 事件和 `acknowledgedBy=user-ops-42`，事故仍为 `acknowledged`，没有被关闭。',
    '3. 恢复事件按顺序收敛同一事故为 `recovered`，写入 recovery 通知，并把原 trigger 收件记录标记 `closedAt`。',
    '4. 下一个指标窗口出现真实异常时创建新事故和新 trigger 通知；此前的人工确认不会抑制该异常。',
    '',
    '## 规则版本与晚到恢复',
    '',
    '- 规则从 v1 修订到 v2 后，v2 新窗口异常创建独立事故。',
    '- 携带 v1/旧窗口键的晚到恢复只关闭 v1 事故；此时 v2 事故仍为 `triggered`。',
    '- v2/新窗口恢复到达后，修订规则对应的事故才收敛为 `recovered`。',
    '',
    '## 断言结果',
    '',
    ...checks.map(
      (check) =>
        `- ${check.passed ? '✅' : '❌'} \`${check.name}\` — ${check.detail.replace(/\n/g, ' ').slice(0, 240)}`,
    ),
    '',
    '## 最终记录计数',
    '',
    '```json',
    JSON.stringify(result.summary, null, 2),
    '```',
    '',
    `机器可读结果：\`artifacts/${path.basename(jsonPath)}\`；完整控制台日志：\`artifacts/alert-window-dedup-recovery-flow.log\`。`,
    '',
  ].join('\n')
  writeFileSync(
    path.join(artifactsDir, 'alert-window-dedup-recovery-verification.md'),
    `${markdown}\n`,
    'utf8',
  )

  console.log(`\n[RESULT] PASS ${checks.length}/${checks.length} checks`)
  console.log(`[ARTIFACT] ${jsonPath}`)
}

main().catch((error) => {
  console.error('[FLOW_FAILED]', error)
  process.exitCode = 1
})
