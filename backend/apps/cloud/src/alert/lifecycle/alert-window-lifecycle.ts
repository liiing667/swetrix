/**
 * Framework-agnostic alert window lifecycle.
 *
 * The rule version and metric window form the deduplication identity for an
 * open alert incident. Trigger repeats in the same window/version are recorded
 * as observations but do not create another incident or notification.
 *
 * Trigger, acknowledgement and recovery are persisted as ordered events. A
 * recovery is keyed by the same alert/rule-version/window as its trigger, so a
 * delayed recovery for an old rule revision can never close the current
 * revision's incident.
 */

export const ALERT_INCIDENT_STATUS = {
  TRIGGERED: 'triggered',
  ACKNOWLEDGED: 'acknowledged',
  RECOVERED: 'recovered',
} as const

export type AlertIncidentStatus =
  (typeof ALERT_INCIDENT_STATUS)[keyof typeof ALERT_INCIDENT_STATUS]

export const ALERT_EVENT_TYPE = {
  TRIGGER: 'trigger',
  REPEAT: 'repeat',
  RECOVERY: 'recovery',
  ACKNOWLEDGE: 'acknowledge',
  RULE_REVISION: 'rule_revision',
} as const

export type AlertEventType =
  (typeof ALERT_EVENT_TYPE)[keyof typeof ALERT_EVENT_TYPE]

export const ALERT_NOTIFICATION_KIND = {
  TRIGGER: 'trigger',
  RECOVERY: 'recovery',
} as const

export type AlertNotificationKind =
  (typeof ALERT_NOTIFICATION_KIND)[keyof typeof ALERT_NOTIFICATION_KIND]

export const ALERT_NOTIFICATION_STATUS = {
  PENDING: 'pending',
  SENT: 'sent',
  FAILED: 'failed',
  SKIPPED: 'skipped',
} as const

export type AlertNotificationStatus =
  (typeof ALERT_NOTIFICATION_STATUS)[keyof typeof ALERT_NOTIFICATION_STATUS]

export interface AlertRuleSnapshot {
  id: string
  version: number
  metric: string
  condition?: string | null
  value?: number | null
  timeWindow?: string | null
  customEvent?: string | null
  /** Stable hash of the query-defining fields. Useful for diagnostics. */
  fingerprint?: string
}

export interface MetricWindow {
  /** Stable identity of the aligned metric window, e.g. 2026-12-07T04:00:00Z/PT15M. */
  key: string
  startAt: number
  endAt: number
  durationSeconds: number
}

export interface AlertChannelSnapshot {
  id: string
  type: string
  name: string
  recipient?: string | null
}

export interface AlertObservation {
  alertId: string
  rule: AlertRuleSnapshot
  window: MetricWindow
  abnormal: boolean
  value: number
  threshold?: number | null
  condition?: string | null
  occurredAt?: number
  /** External event order. When omitted, the engine assigns arrival order. */
  sequence?: number
  source?: string
  details?: Record<string, unknown>
  channels?: AlertChannelSnapshot[]
}

export interface AlertIncidentRecord {
  id: string
  alertId: string
  ruleVersion: number
  windowKey: string
  windowStartAt: number | null
  windowEndAt: number | null
  status: AlertIncidentStatus
  firstTriggeredAt: number
  lastObservedAt: number
  triggerCount: number
  acknowledgedAt: number | null
  acknowledgedBy: string | null
  recoveredAt: number | null
  lastValue: number | null
  lastDetails: Record<string, unknown> | null
}

export interface AlertEventRecord {
  id: string
  alertId: string
  incidentId: string | null
  type: AlertEventType
  ruleVersion: number
  windowKey: string
  sequence: number
  occurredAt: number
  receivedAt: number
  payload: Record<string, unknown>
}

export interface AlertNotificationRecord {
  id: string
  alertId: string
  incidentId: string
  channelId: string | null
  channelType: string
  channelName: string
  recipient: string | null
  kind: AlertNotificationKind
  dedupeKey: string
  status: AlertNotificationStatus
  subject: string | null
  body: string | null
  providerMessageId: string | null
  error: string | null
  createdAt: number
  sentAt: number | null
  closedAt: number | null
}

export interface LifecycleEvaluation {
  action: 'opened' | 'repeated' | 'recovered' | 'ignored_recovery'
  incident: AlertIncidentRecord | null
  event: AlertEventRecord
  channels: AlertChannelSnapshot[]
  notifications: AlertNotificationRecord[]
}

export interface NotificationDeliveryResult {
  status: Extract<AlertNotificationStatus, 'sent' | 'failed' | 'skipped'>
  providerMessageId?: string | null
  error?: string | null
}

export interface NotificationSender {
  send(
    record: AlertNotificationRecord,
    message: { subject: string; body: string },
  ): Promise<NotificationDeliveryResult>
}

export interface AlertLifecycleStore {
  findIncidentByWindowDedupe(
    dedupeKey: string,
  ): Promise<AlertIncidentRecord | null>
  findIncident(id: string): Promise<AlertIncidentRecord | null>
  saveIncident(incident: AlertIncidentRecord): Promise<AlertIncidentRecord>
  appendEvent(
    event: Omit<AlertEventRecord, 'id'> & { id?: string },
  ): Promise<AlertEventRecord>
  listEvents(alertId: string): Promise<AlertEventRecord[]>
  findNotificationByDedupe(
    dedupeKey: string,
  ): Promise<AlertNotificationRecord | null>
  saveNotification(
    notification: AlertNotificationRecord,
  ): Promise<AlertNotificationRecord>
  listNotifications(options?: {
    alertId?: string
    incidentId?: string
  }): Promise<AlertNotificationRecord[]>
}

export interface AlertLifecycleEngineOptions {
  now?: () => number
  idFactory?: (prefix: string) => string
}

export const buildWindowDedupeKey = (
  alertId: string,
  ruleVersion: number,
  windowKey: string,
): string => `${alertId}::v${ruleVersion}::${windowKey}`

export const buildNotificationDedupeKey = (
  incidentId: string,
  kind: AlertNotificationKind,
  channel: AlertChannelSnapshot,
): string =>
  `${incidentId}::${kind}::${channel.id || `${channel.type}:${channel.recipient ?? channel.name}`}`

/** Align a timestamp to a fixed metric-window bucket. */
export const alignMetricWindow = (
  occurredAt: number,
  durationSeconds: number,
): MetricWindow => {
  const durationMs = Math.max(1, Math.floor(durationSeconds)) * 1000
  const startAt = Math.floor(occurredAt / durationMs) * durationMs
  const endAt = startAt + durationMs
  const format = (ms: number) =>
    new Date(ms).toISOString().replace('.000Z', 'Z')
  return {
    key: `${format(startAt)}/${Math.floor(durationSeconds)}s`,
    startAt,
    endAt,
    durationSeconds: Math.floor(durationSeconds),
  }
}

export const stableRuleFingerprint = (rule: AlertRuleSnapshot): string => {
  const payload = {
    metric: rule.metric,
    condition: rule.condition ?? null,
    value: rule.value ?? null,
    timeWindow: rule.timeWindow ?? null,
    customEvent: rule.customEvent ?? null,
  }
  const text = JSON.stringify(payload, Object.keys(payload).sort())
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * Reduce an unordered event log into the canonical incident state. Events are
 * ordered by occurrence time and then explicit sequence. This is the same
 * convergence rule used by the live engine.
 */
export const reduceAlertEvents = (
  events: AlertEventRecord[],
): Map<string, AlertIncidentRecord> => {
  const incidents = new Map<string, AlertIncidentRecord>()
  const ordered = [...events].sort((a, b) => {
    if (a.occurredAt !== b.occurredAt) return a.occurredAt - b.occurredAt
    return a.sequence - b.sequence
  })

  for (const event of ordered) {
    if (!event.incidentId) continue
    let incident = incidents.get(event.incidentId)
    if (!incident) {
      incident = {
        id: event.incidentId,
        alertId: event.alertId,
        ruleVersion: event.ruleVersion,
        windowKey: event.windowKey,
        windowStartAt: (event.payload.windowStartAt as number) ?? null,
        windowEndAt: (event.payload.windowEndAt as number) ?? null,
        status: ALERT_INCIDENT_STATUS.TRIGGERED,
        firstTriggeredAt: event.occurredAt,
        lastObservedAt: event.occurredAt,
        triggerCount: 0,
        acknowledgedAt: null,
        acknowledgedBy: null,
        recoveredAt: null,
        lastValue: (event.payload.value as number) ?? null,
        lastDetails: (event.payload.details as Record<string, unknown>) ?? null,
      }
      incidents.set(incident.id, incident)
    }

    incident.lastObservedAt = Math.max(
      incident.lastObservedAt,
      event.occurredAt,
    )
    if (typeof event.payload.value === 'number') {
      incident.lastValue = event.payload.value
    }
    if (event.payload.details) {
      incident.lastDetails = event.payload.details as Record<string, unknown>
    }

    if (event.type === ALERT_EVENT_TYPE.TRIGGER) {
      incident.status = ALERT_INCIDENT_STATUS.TRIGGERED
      incident.triggerCount += 1
      incident.firstTriggeredAt = Math.min(
        incident.firstTriggeredAt,
        event.occurredAt,
      )
      incident.recoveredAt = null
    } else if (event.type === ALERT_EVENT_TYPE.REPEAT) {
      incident.triggerCount += 1
    } else if (event.type === ALERT_EVENT_TYPE.ACKNOWLEDGE) {
      incident.status = ALERT_INCIDENT_STATUS.ACKNOWLEDGED
      incident.acknowledgedAt = event.occurredAt
      incident.acknowledgedBy = (event.payload.userId as string) ?? null
    } else if (event.type === ALERT_EVENT_TYPE.RECOVERY) {
      incident.status = ALERT_INCIDENT_STATUS.RECOVERED
      incident.recoveredAt = event.occurredAt
      incident.acknowledgedAt = null
      incident.acknowledgedBy = null
    }
  }

  return incidents
}

export class AlertWindowLifecycleEngine {
  private readonly now: () => number
  private readonly idFactory: (prefix: string) => string
  private sequenceCursor = 0
  private readonly store: AlertLifecycleStore

  constructor(
    store: AlertLifecycleStore,
    options: AlertLifecycleEngineOptions = {},
  ) {
    this.store = store
    this.now = options.now ?? (() => Date.now())
    this.idFactory =
      options.idFactory ??
      ((prefix: string) => `${prefix}_${++this.sequenceCursor}_${this.now()}`)
  }

  private nextSequence(input?: number): number {
    if (typeof input === 'number' && Number.isFinite(input)) return input
    this.sequenceCursor += 1
    return this.now() * 1_000 + this.sequenceCursor
  }

  async recordObservation(
    input: AlertObservation,
  ): Promise<LifecycleEvaluation> {
    const receivedAt = this.now()
    const occurredAt = input.occurredAt ?? receivedAt
    const sequence = this.nextSequence(input.sequence)
    const channels = input.channels ?? []
    const dedupeKey = buildWindowDedupeKey(
      input.alertId,
      input.rule.version,
      input.window.key,
    )
    const existing = await this.store.findIncidentByWindowDedupe(dedupeKey)

    if (input.abnormal) {
      if (!existing) {
        const incident: AlertIncidentRecord = {
          id: this.idFactory('inc'),
          alertId: input.alertId,
          ruleVersion: input.rule.version,
          windowKey: input.window.key,
          windowStartAt: input.window.startAt,
          windowEndAt: input.window.endAt,
          status: ALERT_INCIDENT_STATUS.TRIGGERED,
          firstTriggeredAt: occurredAt,
          lastObservedAt: occurredAt,
          triggerCount: 1,
          acknowledgedAt: null,
          acknowledgedBy: null,
          recoveredAt: null,
          lastValue: input.value,
          lastDetails: input.details ?? null,
        }
        const savedIncident = await this.store.saveIncident(incident)
        const event = await this.store.appendEvent({
          id: this.idFactory('evt'),
          alertId: input.alertId,
          incidentId: savedIncident.id,
          type: ALERT_EVENT_TYPE.TRIGGER,
          ruleVersion: input.rule.version,
          windowKey: input.window.key,
          sequence,
          occurredAt,
          receivedAt,
          payload: {
            value: input.value,
            threshold: input.threshold ?? input.rule.value ?? null,
            condition: input.condition ?? input.rule.condition ?? null,
            source: input.source ?? 'scan',
            windowStartAt: input.window.startAt,
            windowEndAt: input.window.endAt,
            details: input.details ?? null,
          },
        })

        return {
          action: 'opened',
          incident: savedIncident,
          event,
          channels,
          notifications: [],
        }
      }

      const updated: AlertIncidentRecord = {
        ...existing,
        lastObservedAt: Math.max(existing.lastObservedAt, occurredAt),
        triggerCount: existing.triggerCount + 1,
        lastValue: input.value,
        lastDetails: input.details ?? existing.lastDetails,
      }
      const savedIncident = await this.store.saveIncident(updated)
      const event = await this.store.appendEvent({
        id: this.idFactory('evt'),
        alertId: input.alertId,
        incidentId: savedIncident.id,
        type: ALERT_EVENT_TYPE.REPEAT,
        ruleVersion: input.rule.version,
        windowKey: input.window.key,
        sequence,
        occurredAt,
        receivedAt,
        payload: {
          value: input.value,
          threshold: input.threshold ?? input.rule.value ?? null,
          condition: input.condition ?? input.rule.condition ?? null,
          source: input.source ?? 'scan',
          triggerCount: savedIncident.triggerCount,
          details: input.details ?? null,
        },
      })
      const notifications = await this.store.listNotifications({
        incidentId: savedIncident.id,
      })

      return {
        action: 'repeated',
        incident: savedIncident,
        event,
        channels,
        notifications,
      }
    }

    if (!existing || existing.status === ALERT_INCIDENT_STATUS.RECOVERED) {
      const event = await this.store.appendEvent({
        id: this.idFactory('evt'),
        alertId: input.alertId,
        incidentId: existing?.id ?? null,
        type: ALERT_EVENT_TYPE.RECOVERY,
        ruleVersion: input.rule.version,
        windowKey: input.window.key,
        sequence,
        occurredAt,
        receivedAt,
        payload: {
          value: input.value,
          source: input.source ?? 'scan',
          withoutOpenIncident: !existing,
          recoveredAfterClosed:
            existing?.status === ALERT_INCIDENT_STATUS.RECOVERED,
          details: input.details ?? null,
        },
      })

      return {
        action: 'ignored_recovery',
        incident: existing,
        event,
        channels,
        notifications: existing
          ? await this.store.listNotifications({ incidentId: existing.id })
          : [],
      }
    }

    const recovered: AlertIncidentRecord = {
      ...existing,
      status: ALERT_INCIDENT_STATUS.RECOVERED,
      recoveredAt: occurredAt,
      lastObservedAt: Math.max(existing.lastObservedAt, occurredAt),
      lastValue: input.value,
      lastDetails: input.details ?? existing.lastDetails,
      acknowledgedAt: null,
      acknowledgedBy: null,
    }
    const savedIncident = await this.store.saveIncident(recovered)
    const event = await this.store.appendEvent({
      id: this.idFactory('evt'),
      alertId: input.alertId,
      incidentId: savedIncident.id,
      type: ALERT_EVENT_TYPE.RECOVERY,
      ruleVersion: input.rule.version,
      windowKey: input.window.key,
      sequence,
      occurredAt,
      receivedAt,
      payload: {
        value: input.value,
        source: input.source ?? 'scan',
        windowStartAt: input.window.startAt,
        windowEndAt: input.window.endAt,
        details: input.details ?? null,
      },
    })

    const triggerNotifications = await this.store.listNotifications({
      incidentId: savedIncident.id,
      // The store API filters incident only; close all trigger records.
    })
    for (const notification of triggerNotifications) {
      if (
        notification.kind === ALERT_NOTIFICATION_KIND.TRIGGER &&
        notification.closedAt === null
      ) {
        await this.store.saveNotification({
          ...notification,
          closedAt: occurredAt,
        })
      }
    }

    const notifications = await this.store.listNotifications({
      incidentId: savedIncident.id,
    })

    return {
      action: 'recovered',
      incident: savedIncident,
      event,
      channels,
      notifications,
    }
  }

  async acknowledgeIncident(
    incidentId: string,
    userId: string,
    occurredAt?: number,
  ): Promise<AlertIncidentRecord> {
    const incident = await this.store.findIncident(incidentId)
    if (!incident) {
      throw new Error(`Alert incident ${incidentId} not found`)
    }
    if (incident.status === ALERT_INCIDENT_STATUS.RECOVERED) {
      throw new Error(`Alert incident ${incidentId} is already recovered`)
    }
    if (incident.status === ALERT_INCIDENT_STATUS.ACKNOWLEDGED) {
      return incident
    }

    const at = occurredAt ?? this.now()
    const updated: AlertIncidentRecord = {
      ...incident,
      status: ALERT_INCIDENT_STATUS.ACKNOWLEDGED,
      acknowledgedAt: at,
      acknowledgedBy: userId,
    }
    await this.store.saveIncident(updated)
    await this.store.appendEvent({
      id: this.idFactory('evt'),
      alertId: incident.alertId,
      incidentId: incident.id,
      type: ALERT_EVENT_TYPE.ACKNOWLEDGE,
      ruleVersion: incident.ruleVersion,
      windowKey: incident.windowKey,
      sequence: this.nextSequence(),
      occurredAt: at,
      receivedAt: this.now(),
      payload: { userId },
    })
    return updated
  }

  async recordRuleRevision(input: {
    alertId: string
    previousVersion: number
    nextRule: AlertRuleSnapshot
    occurredAt?: number
    userId?: string | null
  }): Promise<AlertEventRecord> {
    const at = input.occurredAt ?? this.now()
    return this.store.appendEvent({
      id: this.idFactory('evt'),
      alertId: input.alertId,
      incidentId: null,
      type: ALERT_EVENT_TYPE.RULE_REVISION,
      ruleVersion: input.nextRule.version,
      windowKey: '*',
      sequence: this.nextSequence(),
      occurredAt: at,
      receivedAt: this.now(),
      payload: {
        previousVersion: input.previousVersion,
        nextVersion: input.nextRule.version,
        fingerprint: input.nextRule.fingerprint ?? null,
        rule: input.nextRule,
        userId: input.userId ?? null,
      },
    })
  }

  async dispatchNotifications(params: {
    incident: AlertIncidentRecord
    kind: AlertNotificationKind
    channels: AlertChannelSnapshot[]
    render: (channel: AlertChannelSnapshot) => { subject: string; body: string }
    sender: NotificationSender
  }): Promise<AlertNotificationRecord[]> {
    const records: AlertNotificationRecord[] = []

    for (const channel of params.channels) {
      const dedupeKey = buildNotificationDedupeKey(
        params.incident.id,
        params.kind,
        channel,
      )
      const existing = await this.store.findNotificationByDedupe(dedupeKey)
      if (existing) {
        records.push(existing)
        continue
      }

      const message = params.render(channel)
      const now = this.now()
      const record: AlertNotificationRecord = {
        id: this.idFactory('ntf'),
        alertId: params.incident.alertId,
        incidentId: params.incident.id,
        channelId: channel.id || null,
        channelType: channel.type,
        channelName: channel.name,
        recipient: channel.recipient ?? null,
        kind: params.kind,
        dedupeKey,
        status: ALERT_NOTIFICATION_STATUS.PENDING,
        subject: message.subject,
        body: message.body,
        providerMessageId: null,
        error: null,
        createdAt: now,
        sentAt: null,
        closedAt: null,
      }
      await this.store.saveNotification(record)

      let delivery: NotificationDeliveryResult
      try {
        delivery = await params.sender.send(record, message)
      } catch (reason) {
        delivery = {
          status: ALERT_NOTIFICATION_STATUS.FAILED,
          error: reason instanceof Error ? reason.message : String(reason),
        }
      }

      const updated: AlertNotificationRecord = {
        ...record,
        status: delivery.status,
        providerMessageId: delivery.providerMessageId ?? null,
        error: delivery.error ?? null,
        sentAt:
          delivery.status === ALERT_NOTIFICATION_STATUS.SENT
            ? this.now()
            : null,
      }
      const saved = await this.store.saveNotification(updated)
      records.push(saved)
    }

    return records
  }
}

/** Deterministic in-memory store used by the offline flow and unit tests. */
export class InMemoryAlertLifecycleStore implements AlertLifecycleStore {
  readonly incidents = new Map<string, AlertIncidentRecord>()
  readonly events: AlertEventRecord[] = []
  readonly notifications = new Map<string, AlertNotificationRecord>()

  async findIncidentByWindowDedupe(
    dedupeKey: string,
  ): Promise<AlertIncidentRecord | null> {
    for (const incident of this.incidents.values()) {
      if (
        buildWindowDedupeKey(
          incident.alertId,
          incident.ruleVersion,
          incident.windowKey,
        ) === dedupeKey
      ) {
        return incident
      }
    }
    return null
  }

  async findIncident(id: string): Promise<AlertIncidentRecord | null> {
    return this.incidents.get(id) ?? null
  }

  async saveIncident(
    incident: AlertIncidentRecord,
  ): Promise<AlertIncidentRecord> {
    this.incidents.set(incident.id, { ...incident })
    return { ...incident }
  }

  async appendEvent(
    event: Omit<AlertEventRecord, 'id'> & { id?: string },
  ): Promise<AlertEventRecord> {
    const saved: AlertEventRecord = {
      ...event,
      id: event.id ?? `evt_${this.events.length + 1}`,
    }
    this.events.push({ ...saved })
    return { ...saved }
  }

  async listEvents(alertId: string): Promise<AlertEventRecord[]> {
    return this.events
      .filter((event) => event.alertId === alertId)
      .map((event) => ({ ...event }))
  }

  async findNotificationByDedupe(
    dedupeKey: string,
  ): Promise<AlertNotificationRecord | null> {
    return this.notifications.get(dedupeKey) ?? null
  }

  async saveNotification(
    notification: AlertNotificationRecord,
  ): Promise<AlertNotificationRecord> {
    this.notifications.set(notification.dedupeKey, { ...notification })
    return { ...notification }
  }

  async listNotifications(options?: {
    alertId?: string
    incidentId?: string
  }): Promise<AlertNotificationRecord[]> {
    return [...this.notifications.values()]
      .filter((notification) => {
        if (options?.alertId && notification.alertId !== options.alertId) {
          return false
        }
        if (
          options?.incidentId &&
          notification.incidentId !== options.incidentId
        ) {
          return false
        }
        return true
      })
      .map((notification) => ({ ...notification }))
  }
}
