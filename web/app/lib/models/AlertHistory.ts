export type AlertIncidentStatus = 'triggered' | 'acknowledged' | 'recovered'

export type AlertEventType =
  | 'trigger'
  | 'repeat'
  | 'recovery'
  | 'acknowledge'
  | 'rule_revision'

export type AlertNotificationKind = 'trigger' | 'recovery'

export type AlertNotificationStatus = 'pending' | 'sent' | 'failed' | 'skipped'

export interface AlertEvent {
  id: string
  incidentId: string | null
  type: AlertEventType
  ruleVersion: number
  windowKey: string
  sequence: number
  occurredAt: number | string
  receivedAt: number | string
  payload?: Record<string, unknown> | null
}

export interface AlertNotificationRecord {
  id: string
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
  createdAt: number | string
  sentAt: number | string | null
  closedAt: number | string | null
}

export interface AlertIncident {
  id: string
  alertId: string
  ruleVersion: number
  windowKey: string
  windowStartAt: number | string | null
  windowEndAt: number | string | null
  status: AlertIncidentStatus
  firstTriggeredAt: number | string
  lastObservedAt: number | string
  triggerCount: number
  acknowledgedAt: number | string | null
  acknowledgedBy: string | null
  recoveredAt: number | string | null
  lastValue: number | null
  lastDetails?: Record<string, unknown> | null
  events?: AlertEvent[]
  notifications?: AlertNotificationRecord[]
}

export interface AlertHistory {
  incidents: AlertIncident[]
  events: AlertEvent[]
  notifications: AlertNotificationRecord[]
}
