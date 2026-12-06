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
import type { AlertEventType } from '../lifecycle/alert-window-lifecycle'

@Entity({ name: 'alert_event' })
@Index('IDX_alert_event_alert_order', ['alertId', 'occurredAt', 'sequence'])
@Index('IDX_alert_event_incident', ['incidentId'])
export class AlertEvent {
  @ApiProperty()
  @PrimaryGeneratedColumn('uuid')
  id: string

  @Index()
  @Column({ name: 'alertId', type: 'varchar', length: 36 })
  alertId: string

  @ManyToOne(() => Alert, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'alertId', referencedColumnName: 'id' })
  alert: Alert

  @Column({ name: 'incidentId', type: 'varchar', length: 36, nullable: true })
  incidentId: string | null

  @ManyToOne(() => AlertIncident, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'incidentId', referencedColumnName: 'id' })
  incident: AlertIncident | null

  @ApiProperty({
    enum: ['trigger', 'repeat', 'recovery', 'acknowledge', 'rule_revision'],
  })
  @Column({ type: 'varchar', length: 32 })
  type: AlertEventType

  @Column({ name: 'rule_version', type: 'int', default: 1 })
  ruleVersion: number

  @Column({ name: 'window_key', type: 'varchar', length: 191 })
  windowKey: string

  @Column({ name: 'event_sequence', type: 'bigint' })
  sequence: number

  @Column({ name: 'occurred_at', type: 'datetime(6)' })
  occurredAt: Date

  @Column({ name: 'received_at', type: 'datetime(6)' })
  receivedAt: Date

  @Column({ type: 'json', nullable: true })
  payload: Record<string, unknown> | null

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date
}
