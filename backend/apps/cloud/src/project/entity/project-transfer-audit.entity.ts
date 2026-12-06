import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm'

export enum ProjectTransferAuditAction {
  Requested = 'requested',
  Confirmed = 'confirmed',
  Cancelled = 'cancelled',
}

@Entity('project_transfer_audit')
@Index('IDX_project_transfer_audit_project', ['projectId', 'created'])
@Index('IDX_project_transfer_audit_token', ['tokenId'])
export class ProjectTransferAudit {
  @PrimaryGeneratedColumn('uuid')
  id: string

  @Column('varchar', { length: 12 })
  projectId: string

  @Column('varchar', { length: 36, nullable: true, default: null })
  tokenId: string | null

  // The user who performed the audited action: requester for request/cancel and
  // the accepting transferee for confirmation.
  @Column('varchar', { length: 36 })
  actorId: string

  @Column('varchar', { length: 36 })
  fromOwnerId: string

  @Column('varchar', { length: 36, nullable: true, default: null })
  toOwnerId: string | null

  @Column('varchar', { length: 36, nullable: true, default: null })
  fromOrganisationId: string | null

  @Column('varchar', { length: 36, nullable: true, default: null })
  toOrganisationId: string | null

  @Column({
    type: 'enum',
    enum: ProjectTransferAuditAction,
  })
  action: ProjectTransferAuditAction

  // JSON snapshot of revoked invitation/share/export counts and any diagnostic
  // details. It is append-only history and is never used for authorization.
  @Column('text', { nullable: true })
  details: string | null

  @CreateDateColumn()
  created: Date
}
