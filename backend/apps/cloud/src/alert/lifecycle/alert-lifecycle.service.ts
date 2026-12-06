import { Injectable, NotFoundException } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { randomUUID } from 'crypto'
import { Repository } from 'typeorm'

import { Alert } from '../entity/alert.entity'
import { AlertIncident } from '../entity/alert-incident.entity'
import { AlertEvent } from '../entity/alert-event.entity'
import { AlertNotificationRecord } from '../entity/alert-notification-record.entity'
import { AlertService } from '../alert.service'
import { NotificationChannel } from '../../notification-channel/entity/notification-channel.entity'
import { ChannelDispatcherService } from '../../notification-channel/dispatchers/channel-dispatcher.service'
import type { RenderedAlertMessage } from '../../notification-channel/dispatchers/types'
import {
  AlertWindowLifecycleEngine,
  type AlertIncidentRecord,
  type AlertLifecycleStore,
  type AlertNotificationKind,
  type AlertNotificationRecord as AlertNotificationRecordModel,
  type AlertChannelSnapshot,
  type LifecycleEvaluation,
  type MetricWindow,
  stableRuleFingerprint,
} from './alert-window-lifecycle'

export interface EvaluateAlertScanParams {
  alert: Alert
  window: MetricWindow
  abnormal: boolean
  value: number
  occurredAt?: Date
  sequence?: number
  channels?: NotificationChannel[]
  threshold?: number | null
  condition?: string | null
  details?: Record<string, unknown>
}

export interface AlertHistorySnapshot {
  incidents: Array<
    AlertIncidentRecord & {
      events: LifecycleEvaluation['event'][]
      notifications: AlertNotificationRecordModel[]
    }
  >
  events: LifecycleEvaluation['event'][]
  notifications: AlertNotificationRecordModel[]
}

const toChannelSnapshot = (
  channel: NotificationChannel,
): AlertChannelSnapshot => {
  const config = channel.config as Record<string, unknown> | undefined
  const recipient =
    (typeof config?.address === 'string' && config.address) ||
    (typeof config?.chatId === 'string' && config.chatId) ||
    (typeof config?.url === 'string' && config.url) ||
    (typeof config?.endpoint === 'string' && config.endpoint) ||
    null

  return {
    id: channel.id,
    type: channel.type,
    name: channel.name,
    recipient,
  }
}

const toRuleSnapshot = (alert: Alert) => ({
  id: alert.id,
  version: alert.ruleVersion ?? 1,
  metric: alert.queryMetric ?? 'unknown',
  condition: alert.queryCondition ?? null,
  value: alert.queryValue ?? null,
  timeWindow: alert.queryTime ?? null,
  customEvent: alert.queryCustomEvent ?? null,
})

@Injectable()
export class AlertLifecycleService {
  private readonly engine: AlertWindowLifecycleEngine
  private readonly store: AlertLifecycleStore

  constructor(
    @InjectRepository(AlertIncident)
    private readonly incidentRepository: Repository<AlertIncident>,
    @InjectRepository(AlertEvent)
    private readonly eventRepository: Repository<AlertEvent>,
    @InjectRepository(AlertNotificationRecord)
    private readonly notificationRepository: Repository<AlertNotificationRecord>,
    private readonly alertService: AlertService,
    private readonly channelDispatcher: ChannelDispatcherService,
  ) {
    this.store = {
      findIncidentByWindowDedupe: async (dedupeKey: string) => {
        const incident = await this.incidentRepository.findOne({
          where: { dedupeKey },
        })
        return incident ? this.mapIncident(incident) : null
      },
      findIncident: async (id: string) => {
        const incident = await this.incidentRepository.findOne({
          where: { id },
        })
        return incident ? this.mapIncident(incident) : null
      },
      saveIncident: async (incident: AlertIncidentRecord) => {
        const entity = this.incidentRepository.create(
          this.incidentToEntity(incident),
        )
        const saved = await this.incidentRepository.save(entity)
        return this.mapIncident(saved)
      },
      appendEvent: async (event) => {
        const entity = this.eventRepository.create({
          id: event.id,
          alertId: event.alertId,
          incidentId: event.incidentId,
          type: event.type,
          ruleVersion: event.ruleVersion,
          windowKey: event.windowKey,
          sequence: event.sequence,
          occurredAt: new Date(event.occurredAt),
          receivedAt: new Date(event.receivedAt),
          payload: event.payload,
        })
        const saved = await this.eventRepository.save(entity)
        return this.mapEvent(saved)
      },
      listEvents: async (alertId: string) => {
        const events = await this.eventRepository.find({
          where: { alertId },
          order: { occurredAt: 'ASC', sequence: 'ASC' },
        })
        return events.map((event) => this.mapEvent(event))
      },
      findNotificationByDedupe: async (dedupeKey: string) => {
        const notification = await this.notificationRepository.findOne({
          where: { dedupeKey },
        })
        return notification ? this.mapNotification(notification) : null
      },
      saveNotification: async (notification: AlertNotificationRecordModel) => {
        const entity = this.notificationRepository.create(
          this.notificationToEntity(notification),
        )
        const saved = await this.notificationRepository.save(entity)
        return this.mapNotification(saved)
      },
      listNotifications: async (options) => {
        const notifications = await this.notificationRepository.find({
          where: {
            ...(options?.alertId ? { alertId: options.alertId } : {}),
            ...(options?.incidentId ? { incidentId: options.incidentId } : {}),
          },
          order: { createdAt: 'ASC' },
        })
        return notifications.map((notification) =>
          this.mapNotification(notification),
        )
      },
    }

    this.engine = new AlertWindowLifecycleEngine(this.store, {
      now: () => Date.now(),
      idFactory: () => randomUUID(),
    })
  }

  async evaluateScan(
    params: EvaluateAlertScanParams,
  ): Promise<LifecycleEvaluation> {
    const { alert } = params
    const channels = params.channels ?? alert.channels ?? []
    const evaluation = await this.engine.recordObservation({
      alertId: alert.id,
      rule: toRuleSnapshot(alert),
      window: params.window,
      abnormal: params.abnormal,
      value: params.value,
      threshold: params.threshold ?? alert.queryValue ?? null,
      condition: params.condition ?? alert.queryCondition ?? null,
      occurredAt: params.occurredAt?.getTime(),
      sequence: params.sequence ?? Date.now(),
      source: 'cron-scan',
      details: params.details,
      channels: channels.map(toChannelSnapshot),
    })

    if (evaluation.incident) {
      await this.alertService.update(alert.id, {
        ruleVersion: alert.ruleVersion ?? 1,
        lastTriggered: new Date(evaluation.incident.lastObservedAt),
        lifecycleStatus: evaluation.incident.status,
        currentIncidentId: evaluation.incident.id,
      } as Partial<Alert>)
    }

    return evaluation
  }

  async recordRuleRevision(
    alert: Alert,
    previousVersion: number,
    userId?: string | null,
  ) {
    return this.engine.recordRuleRevision({
      alertId: alert.id,
      previousVersion,
      nextRule: {
        ...toRuleSnapshot(alert),
        fingerprint: stableRuleFingerprint(toRuleSnapshot(alert)),
      },
      occurredAt: Date.now(),
      userId: userId ?? null,
    })
  }

  async acknowledgeIncident(
    alertId: string,
    incidentId: string,
    userId: string,
  ): Promise<AlertIncidentRecord> {
    const incident = await this.incidentRepository.findOne({
      where: { id: incidentId, alertId },
    })
    if (!incident) {
      throw new NotFoundException('Alert incident not found')
    }

    const acknowledged = await this.engine.acknowledgeIncident(
      incidentId,
      userId,
      Date.now(),
    )
    await this.alertService.update(alertId, {
      lifecycleStatus: acknowledged.status,
      currentIncidentId: acknowledged.id,
    } as Partial<Alert>)
    return acknowledged
  }

  async dispatchEvaluationNotifications(params: {
    evaluation: LifecycleEvaluation
    kind: AlertNotificationKind
    channels: NotificationChannel[]
    message: RenderedAlertMessage
  }): Promise<AlertNotificationRecordModel[]> {
    const { evaluation, kind, channels, message } = params
    if (!evaluation.incident) return []

    const eligibleChannels = channels.filter((channel) =>
      this.channelDispatcher.isVerifiedAndActive(channel),
    )

    return this.engine.dispatchNotifications({
      incident: evaluation.incident,
      kind,
      channels: eligibleChannels.map(toChannelSnapshot),
      render: () => ({
        subject: message.subject || 'Swetrix alert',
        body: message.body,
      }),
      sender: {
        send: async (record) => {
          const channel = eligibleChannels.find(
            (candidate) => candidate.id === record.channelId,
          )
          if (!channel) {
            return {
              status: 'skipped' as const,
              error: 'Channel is no longer available',
            }
          }
          await this.channelDispatcher.sendOne(channel, message)
          return { status: 'sent' as const, providerMessageId: null }
        },
      },
    })
  }

  async getHistory(alertId: string, take = 50): Promise<AlertHistorySnapshot> {
    const limit = Math.min(Math.max(take, 1), 200)
    const [incidents, events, notifications] = await Promise.all([
      this.incidentRepository.find({
        where: { alertId },
        order: { firstTriggeredAt: 'DESC' },
        take: limit,
      }),
      this.eventRepository.find({
        where: { alertId },
        order: { occurredAt: 'DESC', sequence: 'DESC' },
        take: 500,
      }),
      this.notificationRepository.find({
        where: { alertId },
        order: { createdAt: 'DESC' },
        take: 500,
      }),
    ])

    const mappedEvents = events.map((event) => this.mapEvent(event))
    const mappedNotifications = notifications.map((notification) =>
      this.mapNotification(notification),
    )

    return {
      incidents: incidents.map((incident) => {
        const record = this.mapIncident(incident)
        return {
          ...record,
          events: mappedEvents
            .filter((event) => event.incidentId === incident.id)
            .reverse(),
          notifications: mappedNotifications.filter(
            (notification) => notification.incidentId === incident.id,
          ),
        }
      }),
      events: mappedEvents,
      notifications: mappedNotifications,
    }
  }

  private mapIncident(entity: AlertIncident): AlertIncidentRecord {
    return {
      id: entity.id,
      alertId: entity.alertId,
      ruleVersion: entity.ruleVersion,
      windowKey: entity.windowKey,
      windowStartAt: entity.windowStartAt
        ? new Date(entity.windowStartAt).getTime()
        : null,
      windowEndAt: entity.windowEndAt
        ? new Date(entity.windowEndAt).getTime()
        : null,
      status: entity.status,
      firstTriggeredAt: new Date(entity.firstTriggeredAt).getTime(),
      lastObservedAt: new Date(entity.lastObservedAt).getTime(),
      triggerCount: entity.triggerCount,
      acknowledgedAt: entity.acknowledgedAt
        ? new Date(entity.acknowledgedAt).getTime()
        : null,
      acknowledgedBy: entity.acknowledgedBy,
      recoveredAt: entity.recoveredAt
        ? new Date(entity.recoveredAt).getTime()
        : null,
      lastValue: entity.lastValue,
      lastDetails: entity.lastDetails ?? null,
    }
  }

  private incidentToEntity(
    record: AlertIncidentRecord,
  ): Partial<AlertIncident> {
    return {
      id: record.id,
      alertId: record.alertId,
      ruleVersion: record.ruleVersion,
      windowKey: record.windowKey,
      dedupeKey: `${record.alertId}::v${record.ruleVersion}::${record.windowKey}`,
      windowStartAt: record.windowStartAt
        ? new Date(record.windowStartAt)
        : null,
      windowEndAt: record.windowEndAt ? new Date(record.windowEndAt) : null,
      status: record.status,
      firstTriggeredAt: new Date(record.firstTriggeredAt),
      lastObservedAt: new Date(record.lastObservedAt),
      triggerCount: record.triggerCount,
      acknowledgedAt: record.acknowledgedAt
        ? new Date(record.acknowledgedAt)
        : null,
      acknowledgedBy: record.acknowledgedBy,
      recoveredAt: record.recoveredAt ? new Date(record.recoveredAt) : null,
      lastValue: record.lastValue,
      lastDetails: record.lastDetails,
    }
  }

  private mapEvent(entity: AlertEvent): LifecycleEvaluation['event'] {
    return {
      id: entity.id,
      alertId: entity.alertId,
      incidentId: entity.incidentId,
      type: entity.type,
      ruleVersion: entity.ruleVersion,
      windowKey: entity.windowKey,
      sequence: Number(entity.sequence),
      occurredAt: new Date(entity.occurredAt).getTime(),
      receivedAt: new Date(entity.receivedAt).getTime(),
      payload: entity.payload ?? {},
    }
  }

  private mapNotification(
    entity: AlertNotificationRecord,
  ): AlertNotificationRecordModel {
    return {
      id: entity.id,
      alertId: entity.alertId,
      incidentId: entity.incidentId,
      channelId: entity.channelId,
      channelType: entity.channelType,
      channelName: entity.channelName,
      recipient: entity.recipient,
      kind: entity.kind,
      dedupeKey: entity.dedupeKey,
      status: entity.status,
      subject: entity.subject,
      body: entity.body,
      providerMessageId: entity.providerMessageId,
      error: entity.error,
      createdAt: new Date(entity.createdAt).getTime(),
      sentAt: entity.sentAt ? new Date(entity.sentAt).getTime() : null,
      closedAt: entity.closedAt ? new Date(entity.closedAt).getTime() : null,
    }
  }

  private notificationToEntity(
    record: AlertNotificationRecordModel,
  ): Partial<AlertNotificationRecord> {
    return {
      id: record.id,
      alertId: record.alertId,
      incidentId: record.incidentId,
      channelId: record.channelId,
      channelType: record.channelType,
      channelName: record.channelName,
      recipient: record.recipient,
      kind: record.kind,
      dedupeKey: record.dedupeKey,
      status: record.status,
      subject: record.subject,
      body: record.body,
      providerMessageId: record.providerMessageId,
      error: record.error,
      createdAt: new Date(record.createdAt),
      sentAt: record.sentAt ? new Date(record.sentAt) : null,
      closedAt: record.closedAt ? new Date(record.closedAt) : null,
    }
  }
}
