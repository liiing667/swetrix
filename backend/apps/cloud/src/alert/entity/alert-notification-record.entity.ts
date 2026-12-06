import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm'
import { ApiProperty } from '@nestjs/swagger'

import { Alert } from './alert.entity'
import { AlertIncident } from './alert-incident.entity'
import type {
  AlertNotificationKind,
  AlertNotificationStatus,
} from '../lifecycle/alert-window-lifecycle'

@Entity({ name: 'alert_notification_record' })
@Index('IDX_alert_notification_alert', ['alertId', 'createdAt'])
@Index('IDX_alert_notification_incident', ['incidentId'])
@Index('IDX_alert_notification_channel', ['channelId'])
export class AlertNotificationRecord {
  @ApiProperty()
  @PrimaryGeneratedColumn('uuid')
  id: string

  @Index()
  @Column({ name: 'alertId', type: 'varchar', length: 36 })
  alertId: string

  @ManyToOne(() => Alert, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'alertId', referencedColumnName: 'id' })
  alert: Alert

  @Column({ name: 'incidentId', type: 'varchar', length: 36 })
  incidentId: string

  @ManyToOne(() => AlertIncident, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'incidentId', referencedColumnName: 'id' })
  incident: AlertIncident

  @Column({ name: 'channelId', type: 'varchar', length: 36, nullable: true })
  channelId: string | null

  @Column({ name: 'channel_type', type: 'varchar', length: 32 })
  channelType: string

  @Column({ name: 'channel_name', type: 'varchar', length: 100 })
  channelName: string

  @Column({ type: 'varchar', length: 500, nullable: true })
  recipient: string | null

  @ApiProperty({ enum: ['trigger', 'recovery'] })
  @Column({ type: 'varchar', length: 16 })
  kind: AlertNotificationKind

  @Column({ name: 'dedupe_key', type: 'varchar', length: 255, unique: true })
  dedupeKey: string

  @ApiProperty({ enum: ['pending', 'sent', 'failed', 'skipped'] })
  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status: AlertNotificationStatus

  @Column({ type: 'varchar', length: 500, nullable: true })
  subject: string | null

  @Column({ type: 'text', nullable: true })
  body: string | null

  @Column({
    name: 'provider_message_id',
    type: 'varchar',
    length: 255,
    nullable: true,
  })
  providerMessageId: string | null

  @Column({ type: 'text', nullable: true })
  error: string | null

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date

  @Column({ name: 'sent_at', type: 'datetime(6)', nullable: true })
  sentAt: Date | null

  @Column({ name: 'closed_at', type: 'datetime(6)', nullable: true })
  closedAt: Date | null
}
