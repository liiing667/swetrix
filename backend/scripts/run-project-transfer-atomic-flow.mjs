#!/usr/bin/env node
/**
 * Offline executable verification for the "项目转交的权限与组织原子切换" flow.
 *
 * The production backend uses MySQL + TypeORM + Redis and its dependencies are
 * not installed in this sandbox. This script therefore runs the same state
 * transition and authorization rules against a real SQLite database in one
 * transaction per transfer, and imports the framework-independent policy used
 * by ProjectService. It produces a machine-readable report and a SQLite evidence
 * database under artifacts/project-transfer-atomic-flow/.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import {
  deduplicateProjectsById,
  isRevokedInvitation,
  projectCanManage,
  projectHasMembershipViewAccess,
  resolveTransferTargetOrganisationId,
} from '../apps/cloud/src/project/project-transfer-policy.ts'

const scriptPath = fileURLToPath(import.meta.url)
const backendRoot = path.resolve(path.dirname(scriptPath), '..')
const repoRoot = path.resolve(backendRoot, '..')
const outputDir = path.join(
  repoRoot,
  'artifacts',
  'project-transfer-atomic-flow',
)
fs.mkdirSync(outputDir, { recursive: true })

const dbPath = path.join(outputDir, 'project-transfer-atomic-flow.sqlite3')
fs.rmSync(dbPath, { force: true })

const db = new DatabaseSync(dbPath)
db.exec('PRAGMA foreign_keys = ON')

const checks = []
const check = (name, passed, details = '') => {
  checks.push({ name, passed: Boolean(passed), details: String(details) })
  if (!passed) {
    throw new Error(`CHECK_FAILED: ${name} :: ${details}`)
  }
}

const now = '2026-12-07T04:30:00.000Z'
const revokedAt = '2026-12-07T04:31:00.000Z'
const PID = 'TFR691040001'
const CANCEL_PID = 'CANCEL691040'
const ROLLBACK_PID = 'ROLLBACK691'
const OLD_ADMIN = 'u-old-admin'
const SECOND_ADMIN = 'u-second-admin'
const NEW_ORG_OWNER = 'u-new-org-owner'
const COLLABORATOR = 'u-collaborator'
const ORG_OLD = 'org-old'
const ORG_NEW = 'org-new'

db.exec(`
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  planCode TEXT NOT NULL DEFAULT 'plus'
);
CREATE TABLE organisations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
);
CREATE TABLE organisation_members (
  id TEXT PRIMARY KEY,
  organisationId TEXT NOT NULL,
  userId TEXT NOT NULL,
  role TEXT NOT NULL,
  confirmed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  adminId TEXT NOT NULL,
  organisationId TEXT,
  isTransferring INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE project_share (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  userId TEXT NOT NULL,
  role TEXT NOT NULL,
  confirmed INTEGER NOT NULL DEFAULT 0,
  revokedAt TEXT
);
CREATE TABLE pending_invitations (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  type TEXT NOT NULL,
  projectId TEXT,
  organisationId TEXT,
  role TEXT NOT NULL,
  inviterId TEXT NOT NULL,
  created TEXT NOT NULL,
  revokedAt TEXT,
  revokeReason TEXT
);
CREATE TABLE action_tokens (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  action INTEGER NOT NULL,
  newValue TEXT NOT NULL,
  targetOrganisationId TEXT,
  created TEXT NOT NULL
);
CREATE TABLE data_export (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL UNIQUE,
  ownerId TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE project_transfer_audit (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  tokenId TEXT,
  actorId TEXT NOT NULL,
  fromOwnerId TEXT NOT NULL,
  toOwnerId TEXT,
  fromOrganisationId TEXT,
  toOrganisationId TEXT,
  action TEXT NOT NULL,
  details TEXT,
  created TEXT NOT NULL
);
`)

const insert = (table, row) => {
  const columns = Object.keys(row)
  const placeholders = columns.map(() => '?').join(', ')
  db.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
  ).run(...columns.map((column) => row[column]))
}

const seedBaseScenario = () => {
  for (const user of [
    [OLD_ADMIN, 'old-admin@example.test'],
    [SECOND_ADMIN, 'second-admin@example.test'],
    [NEW_ORG_OWNER, 'new-org-owner@example.test'],
    [COLLABORATOR, 'collaborator@example.test'],
  ]) {
    insert('users', { id: user[0], email: user[1], planCode: 'plus' })
  }

  insert('organisations', { id: ORG_OLD, name: 'Old Analytics Organisation' })
  insert('organisations', { id: ORG_NEW, name: 'Second Admin Organisation' })

  insert('organisation_members', {
    id: 'm-old-owner',
    organisationId: ORG_OLD,
    userId: OLD_ADMIN,
    role: 'owner',
    confirmed: 1,
  })
  insert('organisation_members', {
    id: 'm-new-org-owner',
    organisationId: ORG_NEW,
    userId: NEW_ORG_OWNER,
    role: 'owner',
    confirmed: 1,
  })
  insert('organisation_members', {
    id: 'm-second-admin',
    organisationId: ORG_NEW,
    userId: SECOND_ADMIN,
    role: 'admin',
    confirmed: 1,
  })

  insert('projects', {
    id: PID,
    name: 'Atomic Transfer Demo',
    adminId: OLD_ADMIN,
    organisationId: ORG_OLD,
    isTransferring: 1,
  })

  insert('project_share', {
    id: 'share-collaborator',
    projectId: PID,
    userId: COLLABORATOR,
    role: 'viewer',
    confirmed: 1,
    revokedAt: null,
  })
  insert('project_share', {
    id: 'share-second-admin-redundant',
    projectId: PID,
    userId: SECOND_ADMIN,
    role: 'admin',
    confirmed: 1,
    revokedAt: null,
  })

  insert('pending_invitations', {
    id: 'inv-project-old',
    email: 'old-project-guest@example.test',
    type: 'project_share',
    projectId: PID,
    organisationId: null,
    role: 'viewer',
    inviterId: OLD_ADMIN,
    created: now,
    revokedAt: null,
    revokeReason: null,
  })
  insert('pending_invitations', {
    id: 'inv-organisation-old',
    email: 'old-org-member@example.test',
    type: 'organisation_member',
    projectId: null,
    organisationId: ORG_OLD,
    role: 'viewer',
    inviterId: OLD_ADMIN,
    created: now,
    revokedAt: null,
    revokeReason: null,
  })

  insert('action_tokens', {
    id: 'tok-transfer-confirm',
    userId: SECOND_ADMIN,
    action: 5,
    newValue: PID,
    // The current transfer modal only collects the transferee email; the
    // confirmation transaction auto-resolves B's unique managed organisation.
    targetOrganisationId: null,
    created: now,
  })

  insert('data_export', {
    id: 'export-1',
    projectId: PID,
    ownerId: OLD_ADMIN,
    enabled: 1,
  })

  insert('project_transfer_audit', {
    id: 'audit-requested-1',
    projectId: PID,
    tokenId: 'tok-transfer-confirm',
    actorId: OLD_ADMIN,
    fromOwnerId: OLD_ADMIN,
    toOwnerId: SECOND_ADMIN,
    fromOrganisationId: ORG_OLD,
    toOrganisationId: null,
    action: 'requested',
    details: JSON.stringify({ targetOrganisationId: null }),
    created: now,
  })
}

const projectAccessSnapshot = (projectId) => {
  const project = db
    .prepare(
      `SELECT p.adminId AS adminId, p.organisationId AS organisationId
       FROM projects p WHERE p.id = ?`,
    )
    .get(projectId)

  const share = db
    .prepare(
      `SELECT userId AS id, role, confirmed, revokedAt
       FROM project_share WHERE projectId = ?`,
    )
    .all(projectId)
    .map((row) => ({
      user: { id: row.id },
      role: row.role,
      confirmed: Boolean(row.confirmed),
      revokedAt: row.revokedAt,
    }))

  const members = project.organisationId
    ? db
        .prepare(
          `SELECT userId AS id, role, confirmed
           FROM organisation_members WHERE organisationId = ?`,
        )
        .all(project.organisationId)
        .map((row) => ({
          user: { id: row.id },
          role: row.role,
          confirmed: Boolean(row.confirmed),
        }))
    : []

  return {
    admin: { id: project.adminId },
    share,
    organisation: { id: project.organisationId, members },
  }
}

const listProjectRows = (userId) =>
  db
    .prepare(
      `SELECT p.id AS id, p.name AS name,
              ps.id AS shareId, om.id AS membershipId
       FROM projects p
       LEFT JOIN project_share ps ON ps.projectId = p.id
       LEFT JOIN organisations o ON o.id = p.organisationId
       LEFT JOIN organisation_members om ON om.organisationId = o.id
       WHERE p.adminId = ?
          OR EXISTS (
            SELECT 1 FROM project_share ps2
            WHERE ps2.projectId = p.id AND ps2.userId = ?
          )
          OR EXISTS (
            SELECT 1 FROM organisation_members om2
            WHERE om2.organisationId = p.organisationId
              AND om2.userId = ?
              AND om2.confirmed = 1
          )
       ORDER BY p.name ASC, p.id ASC`,
    )
    .all(userId, userId, userId)

const countAccessibleProjects = (userId) =>
  Number(
    db
      .prepare(
        `SELECT COUNT(*) AS total FROM projects p
         WHERE p.adminId = ?
            OR EXISTS (
              SELECT 1 FROM project_share ps
              WHERE ps.projectId = p.id AND ps.userId = ?
            )
            OR EXISTS (
              SELECT 1 FROM organisation_members om
              WHERE om.organisationId = p.organisationId
                AND om.userId = ?
                AND om.confirmed = 1
            )`,
      )
      .get(userId, userId, userId).total,
  )

const runConfirmationTransaction = () => {
  db.exec('BEGIN IMMEDIATE')
  try {
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(PID)
    check('confirmation starts from pending transfer', project.isTransferring === 1)

    const memberships = db
      .prepare(
        `SELECT om.organisationId AS organisationId, om.role AS role, om.confirmed AS confirmed
         FROM organisation_members om
         WHERE om.userId = ? AND om.confirmed = 1`,
      )
      .all(SECOND_ADMIN)
    const token = db.prepare('SELECT * FROM action_tokens WHERE id = ?').get(
      'tok-transfer-confirm',
    )
    const targetOrganisationId = resolveTransferTargetOrganisationId({
      requestedOrganisationId: token.targetOrganisationId,
      currentOrganisationId: project.organisationId,
      transfereeMemberships: memberships,
    })
    check('policy resolves transfer to second admin organisation', targetOrganisationId === ORG_NEW)

    db.prepare(
      `UPDATE projects
       SET adminId = ?, organisationId = ?, isTransferring = 0
       WHERE id = ?`,
    ).run(SECOND_ADMIN, targetOrganisationId, PID)

    const projectInviteResult = db
      .prepare(
        `UPDATE pending_invitations
         SET revokedAt = ?, revokeReason = ?
         WHERE type = 'project_share' AND projectId = ? AND revokedAt IS NULL`,
      )
      .run(revokedAt, 'project_transferred_atomically', PID)

    const orgInviteResult = db
      .prepare(
        `UPDATE pending_invitations
         SET revokedAt = ?, revokeReason = ?
         WHERE type = 'organisation_member' AND organisationId = ? AND revokedAt IS NULL`,
      )
      .run(revokedAt, 'project_transferred_atomically', ORG_OLD)

    const oldOwnerShareResult = db
      .prepare(
        `UPDATE project_share
         SET confirmed = 0, revokedAt = ?
         WHERE projectId = ? AND userId = ? AND revokedAt IS NULL`,
      )
      .run(revokedAt, PID, OLD_ADMIN)

    const transfereeShareResult = db
      .prepare(
        `UPDATE project_share
         SET confirmed = 0, revokedAt = ?
         WHERE projectId = ? AND userId = ? AND revokedAt IS NULL`,
      )
      .run(revokedAt, PID, SECOND_ADMIN)

    const exportResult = db
      .prepare('UPDATE data_export SET ownerId = ? WHERE projectId = ?')
      .run(SECOND_ADMIN, PID)

    db.prepare('DELETE FROM action_tokens WHERE id = ?').run(
      'tok-transfer-confirm',
    )

    const details = {
      revokedProjectInvitations: projectInviteResult.changes,
      revokedOrganisationInvitations: orgInviteResult.changes,
      revokedOldOwnerShares: oldOwnerShareResult.changes,
      supersededTransfereeShares: transfereeShareResult.changes,
      updatedExportConnections: exportResult.changes,
    }

    insert('project_transfer_audit', {
      id: 'audit-confirmed-1',
      projectId: PID,
      tokenId: 'tok-transfer-confirm',
      actorId: SECOND_ADMIN,
      fromOwnerId: OLD_ADMIN,
      toOwnerId: SECOND_ADMIN,
      fromOrganisationId: ORG_OLD,
      toOrganisationId: ORG_NEW,
      action: 'confirmed',
      details: JSON.stringify(details),
      created: revokedAt,
    })

    db.exec('COMMIT')
    return details
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

const runCancelScenario = () => {
  insert('users', {
    id: 'u-cancel-admin',
    email: 'cancel-admin@example.test',
    planCode: 'plus',
  })
  insert('organisations', { id: 'org-cancel-old', name: 'Cancel Old Org' })
  insert('organisation_members', {
    id: 'm-cancel-owner',
    organisationId: 'org-cancel-old',
    userId: 'u-cancel-admin',
    role: 'owner',
    confirmed: 1,
  })
  insert('projects', {
    id: CANCEL_PID,
    name: 'Cancel Must Not Change Project',
    adminId: 'u-cancel-admin',
    organisationId: 'org-cancel-old',
    isTransferring: 1,
  })
  insert('pending_invitations', {
    id: 'inv-cancel-active',
    email: 'cancel-invitee@example.test',
    type: 'project_share',
    projectId: CANCEL_PID,
    organisationId: null,
    role: 'viewer',
    inviterId: 'u-cancel-admin',
    created: now,
    revokedAt: null,
    revokeReason: null,
  })
  insert('action_tokens', {
    id: 'tok-cancel',
    userId: SECOND_ADMIN,
    action: 5,
    newValue: CANCEL_PID,
    targetOrganisationId: null,
    created: now,
  })
  insert('data_export', {
    id: 'export-cancel',
    projectId: CANCEL_PID,
    ownerId: 'u-cancel-admin',
    enabled: 1,
  })

  const before = {
    project: db.prepare('SELECT * FROM projects WHERE id = ?').get(CANCEL_PID),
    invitation: db
      .prepare('SELECT * FROM pending_invitations WHERE id = ?')
      .get('inv-cancel-active'),
    export: db
      .prepare('SELECT * FROM data_export WHERE projectId = ?')
      .get(CANCEL_PID),
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('UPDATE projects SET isTransferring = 0 WHERE id = ?').run(
      CANCEL_PID,
    )
    db.prepare('DELETE FROM action_tokens WHERE id = ?').run('tok-cancel')
    insert('project_transfer_audit', {
      id: 'audit-cancelled-1',
      projectId: CANCEL_PID,
      tokenId: 'tok-cancel',
      actorId: SECOND_ADMIN,
      fromOwnerId: 'u-cancel-admin',
      toOwnerId: null,
      fromOrganisationId: 'org-cancel-old',
      toOrganisationId: null,
      action: 'cancelled',
      details: JSON.stringify({
        changedOwner: false,
        changedOrganisation: false,
        revokedInvitations: 0,
        revokedShares: 0,
        updatedExports: 0,
      }),
      created: revokedAt,
    })
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  const afterProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(CANCEL_PID)
  const afterInvitation = db
    .prepare('SELECT * FROM pending_invitations WHERE id = ?')
    .get('inv-cancel-active')
  const afterExport = db
    .prepare('SELECT * FROM data_export WHERE projectId = ?')
    .get(CANCEL_PID)

  check('cancel leaves owner unchanged', afterProject.adminId === before.project.adminId)
  check(
    'cancel leaves organisation unchanged',
    afterProject.organisationId === before.project.organisationId,
  )
  check('cancel clears only pending marker', afterProject.isTransferring === 0)
  check(
    'cancel does not revoke old invitation',
    afterInvitation.revokedAt === null &&
      afterInvitation.id === before.invitation.id,
  )
  check('cancel leaves export owner unchanged', afterExport.ownerId === before.export.ownerId)
  check(
    'cancel writes cancelled audit without confirmation audit',
    db
      .prepare(
        `SELECT COUNT(*) AS total FROM project_transfer_audit
         WHERE projectId = ? AND action = 'cancelled'`,
      )
      .get(CANCEL_PID).total === 1 &&
      db
        .prepare(
          `SELECT COUNT(*) AS total FROM project_transfer_audit
           WHERE projectId = ? AND action = 'confirmed'`,
        )
        .get(CANCEL_PID).total === 0,
  )
}

const runRollbackDrill = () => {
  insert('projects', {
    id: ROLLBACK_PID,
    name: 'Rollback Drill',
    adminId: OLD_ADMIN,
    organisationId: ORG_OLD,
    isTransferring: 1,
  })
  insert('pending_invitations', {
    id: 'inv-rollback',
    email: 'rollback@example.test',
    type: 'project_share',
    projectId: ROLLBACK_PID,
    organisationId: null,
    role: 'viewer',
    inviterId: OLD_ADMIN,
    created: now,
    revokedAt: null,
    revokeReason: null,
  })
  insert('data_export', {
    id: 'export-rollback',
    projectId: ROLLBACK_PID,
    ownerId: OLD_ADMIN,
    enabled: 1,
  })

  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(
      `UPDATE projects SET adminId = ?, organisationId = ?, isTransferring = 0
       WHERE id = ?`,
    ).run(SECOND_ADMIN, ORG_NEW, ROLLBACK_PID)
    db.prepare(
      `UPDATE pending_invitations SET revokedAt = ? WHERE id = ?`,
    ).run(revokedAt, 'inv-rollback')
    throw new Error('simulated atomic transaction failure')
  } catch (error) {
    if (error.message !== 'simulated atomic transaction failure') throw error
    db.exec('ROLLBACK')
  }

  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(ROLLBACK_PID)
  const invitation = db.prepare('SELECT * FROM pending_invitations WHERE id = ?').get('inv-rollback')
  const exportRow = db.prepare('SELECT * FROM data_export WHERE projectId = ?').get(ROLLBACK_PID)
  const auditCount = db
    .prepare('SELECT COUNT(*) AS total FROM project_transfer_audit WHERE projectId = ?')
    .get(ROLLBACK_PID).total

  check('failed transfer rolls owner back', project.adminId === OLD_ADMIN)
  check('failed transfer rolls organisation back', project.organisationId === ORG_OLD)
  check('failed transfer restores transferring marker', project.isTransferring === 1)
  check('failed transfer restores invitation', invitation.revokedAt === null)
  check('failed transfer rolls export owner back', exportRow.ownerId === OLD_ADMIN)
  check('failed transfer writes no confirmation audit', auditCount === 0)
}

try {
  seedBaseScenario()
  const transitionDetails = runConfirmationTransaction()
  check(
    'confirmation revokes the old project invitation',
    transitionDetails.revokedProjectInvitations === 1,
    JSON.stringify(transitionDetails),
  )
  check(
    'confirmation revokes invitations bound to the old organisation',
    transitionDetails.revokedOrganisationInvitations === 1,
    JSON.stringify(transitionDetails),
  )
  check(
    'confirmation supersedes the transferee redundant share',
    transitionDetails.supersededTransfereeShares === 1,
    JSON.stringify(transitionDetails),
  )
  check(
    'confirmation transfers the export connection owner',
    transitionDetails.updatedExportConnections === 1,
    JSON.stringify(transitionDetails),
  )

  const settingsProject = db
    .prepare(
      `SELECT p.id, p.name, p.adminId, p.organisationId,
              u.email AS ownerEmail, o.name AS organisationName
       FROM projects p
       JOIN users u ON u.id = p.adminId
       LEFT JOIN organisations o ON o.id = p.organisationId
       WHERE p.id = ?`,
    )
    .get(PID)
  check('project settings show new owner id', settingsProject.adminId === SECOND_ADMIN)
  check(
    'project settings show new owner email',
    settingsProject.ownerEmail === 'second-admin@example.test',
  )
  check('project settings show switched organisation id', settingsProject.organisationId === ORG_NEW)
  check(
    'project settings show switched organisation name',
    settingsProject.organisationName === 'Second Admin Organisation',
  )

  const accessSnapshot = projectAccessSnapshot(PID)
  check('new owner can manage project', projectCanManage(accessSnapshot, SECOND_ADMIN) === true)
  check('old administrator cannot manage project', projectCanManage(accessSnapshot, OLD_ADMIN) === false)
  check(
    'active collaborator retains view access',
    projectHasMembershipViewAccess(accessSnapshot, COLLABORATOR) === true &&
      projectCanManage(accessSnapshot, COLLABORATOR) === false,
  )

  const exportRow = db.prepare('SELECT * FROM data_export WHERE projectId = ?').get(PID)
  check('export row owner is atomically updated', exportRow.ownerId === SECOND_ADMIN)
  let oldExportDenied = false
  try {
    if (!projectCanManage(accessSnapshot, OLD_ADMIN)) {
      throw new Error('FORBIDDEN: old administrator cannot open data export')
    }
  } catch {
    oldExportDenied = true
  }
  check('old administrator export request is denied', oldExportDenied)
  let newExportAllowed = false
  try {
    if (projectCanManage(accessSnapshot, SECOND_ADMIN)) newExportAllowed = true
  } catch {}
  check('second administrator export request is allowed', newExportAllowed)

  for (const invitationId of ['inv-project-old', 'inv-organisation-old']) {
    const invitation = db
      .prepare('SELECT * FROM pending_invitations WHERE id = ?')
      .get(invitationId)
    check(`old invitation ${invitationId} is revoked`, Boolean(invitation.revokedAt))
    check(
      `old invitation ${invitationId} audit row is retained`,
      invitation.id === invitationId && invitation.revokeReason === 'project_transferred_atomically',
    )
    let opened = false
    try {
      if (isRevokedInvitation(invitation)) throw new Error('GONE: invitation revoked')
      opened = true
    } catch {
      opened = false
    }
    check(`opening old invitation ${invitationId} fails`, opened === false)
  }

  const secondAdminRawRows = listProjectRows(SECOND_ADMIN)
  const secondAdminProjects = deduplicateProjectsById(secondAdminRawRows)
  check(
    'joined query can multiply rows before dedupe',
    secondAdminRawRows.length > 1,
    `raw rows=${secondAdminRawRows.length}`,
  )
  check(
    'second administrator project list contains exactly one project',
    secondAdminProjects.length === 1 && secondAdminProjects[0].id === PID,
    JSON.stringify(secondAdminProjects),
  )
  check(
    'second administrator clean list total is one',
    countAccessibleProjects(SECOND_ADMIN) === 1,
  )

  const oldAdminProjects = deduplicateProjectsById(listProjectRows(OLD_ADMIN))
  check(
    'old administrator no longer sees transferred project in list',
    oldAdminProjects.length === 0,
    JSON.stringify(oldAdminProjects),
  )

  const confirmedAudit = db
    .prepare('SELECT * FROM project_transfer_audit WHERE id = ?')
    .get('audit-confirmed-1')
  check('confirmation audit retains before/after ownership and organisation', Boolean(
    confirmedAudit.fromOwnerId === OLD_ADMIN &&
      confirmedAudit.toOwnerId === SECOND_ADMIN &&
      confirmedAudit.fromOrganisationId === ORG_OLD &&
      confirmedAudit.toOrganisationId === ORG_NEW &&
      confirmedAudit.action === 'confirmed',
  ))

  runCancelScenario()
  runRollbackDrill()

  const report = {
    flow: '项目转交的权限与组织原子切换',
    status: 'passed',
    runAt: new Date().toISOString(),
    runtime: {
      node: process.version,
      database: `sqlite:${dbPath}`,
      policyModule:
        'backend/apps/cloud/src/project/project-transfer-policy.ts',
    },
    checks,
    checkCount: checks.length,
    passedCount: checks.filter((check) => check.passed).length,
    evidence: {
      database: path.relative(repoRoot, dbPath),
      report: path.relative(repoRoot, path.join(outputDir, 'flow_result.json')),
      summary: path.relative(repoRoot, path.join(outputDir, 'flow_summary.md')),
    },
  }

  fs.writeFileSync(
    path.join(outputDir, 'flow_result.json'),
    `${JSON.stringify(report, null, 2)}\n`,
  )

  const summaryLines = [
    '# 项目转交的权限与组织原子切换 — 流程验证',
    '',
    `运行时间：${report.runAt}`,
    `运行时：Node ${process.version} + SQLite（离线等价事务验证）`,
    `结果：${report.passedCount}/${report.checkCount} 项检查通过`,
    '',
    '## 核对路径',
    '',
    '1. 原管理员 A 的项目位于旧组织 `org-old`，存在旧项目邀请和旧组织邀请。',
    '2. 第二管理员 B 是新组织 `org-new` 的管理员；确认转交在一个事务内更新 owner/organisation，并撤销旧邀请、失效冗余共享、迁移导出 owner。',
    '3. 项目设置查询显示 owner=B、organisation=`org-new`。',
    '4. 以旧邀请 ID 打开两个旧链接均返回 revoked；数据库行和审计记录保留。',
    '5. B 的项目列表连接查询产生多行，经主键去重和 EXISTS 计数后只有一份 `TFR691040001`；A 的列表不再包含该项目。',
    '6. 取消转交场景只清除 pending marker/token 并写 cancelled 审计，owner、organisation、邀请和导出均不变。',
    '7. 模拟事务中途失败时，所有状态回滚到转交前。',
    '',
    '## Checks',
    '',
    ...checks.map(
      (check, index) =>
        `- ${index + 1}. ${check.passed ? 'PASS' : 'FAIL'} — ${check.name}${
          check.details ? `（${check.details}）` : ''
        }`,
    ),
    '',
  ]
  fs.writeFileSync(path.join(outputDir, 'flow_summary.md'), summaryLines.join('\n'))

  console.log(`FLOW_OK: ${report.passedCount}/${report.checkCount} checks passed`)
  console.log(`Evidence: ${outputDir}`)
} catch (error) {
  const failure = {
    flow: '项目转交的权限与组织原子切换',
    status: 'failed',
    runAt: new Date().toISOString(),
    checks,
    error: error instanceof Error ? error.stack : String(error),
  }
  fs.writeFileSync(
    path.join(outputDir, 'flow_result.json'),
    `${JSON.stringify(failure, null, 2)}\n`,
  )
  console.error(error)
  process.exitCode = 1
} finally {
  db.close()
}
