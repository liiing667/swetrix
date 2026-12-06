import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm'
import { ApiProperty } from '@nestjs/swagger'

import { Alert } from './alert.entity'
import type { AlertIncidentStatus } from '../lifecycle/alert-window-lifecycle'

@Entity({ name: 'alert_incident' })
@Index('IDX_alert_incident_alert_status', ['alertId', 'status'])
@Index(
  'UQ_alert_incident_window_version',
  ['alertId', 'ruleVersion', 'windowKey'],
  { unique: true },
)
export class AlertIncident {
  @ApiProperty()
  @PrimaryGeneratedColumn('uuid')
  id: string

  @Index()
  @Column({ name: 'alertId', type: 'varchar', length: 36 })
  alertId: string

  @ManyToOne(() => Alert, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'alertId', referencedColumnName: 'id' })
  alert: Alert

  @ApiProperty()
  @Column({ name: 'rule_version', type: 'int', default: 1 })
  ruleVersion: number

  @ApiProperty()
  @Column({ name: 'window_key', type: 'varchar', length: 191 })
  windowKey: string

  @Column({ name: 'dedupe_key', type: 'varchar', length: 255, unique: true })
  dedupeKey: string

  @Column({ name: 'window_start_at', type: 'datetime', nullable: true })
  windowStartAt: Date | null

  @Column({ name: 'window_end_at', type: 'datetime', nullable: true })
  windowEndAt: Date | null

  @ApiProperty({ enum: ['triggered', 'acknowledged', 'recovered'] })
  @Column({
    type: 'varchar',
    length: 32,
    default: 'triggered',
  })
  status: AlertIncidentStatus

  @Column({ name: 'first_triggered_at', type: 'datetime' })
  firstTriggeredAt: Date

  @Column({ name: 'last_observed_at', type: 'datetime' })
  lastObservedAt: Date

  @Column({ name: 'trigger_count', type: 'int', default: 1 })
  triggerCount: number

  @Column({ name: 'acknowledged_at', type: 'datetime', nullable: true })
  acknowledgedAt: Date | null

  @Column({
    name: 'acknowledged_by',
    type: 'varchar',
    length: 36,
    nullable: true,
  })
  acknowledgedBy: string | null

  @Column({ name: 'recovered_at', type: 'datetime', nullable: true })
  recoveredAt: Date | null

  @Column({ name: 'last_value', type: 'double', nullable: true })
  lastValue: number | null

  @Column({ name: 'last_details', type: 'json', nullable: true })
  lastDetails: Record<string, unknown> | null

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date
}
