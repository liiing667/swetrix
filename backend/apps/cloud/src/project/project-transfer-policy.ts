/**
 * Framework-independent rules for the atomic project transfer flow.
 *
 * The Nest/TypeORM service executes these decisions inside one database
 * transaction. Keeping the pure rules here lets the offline flow verifier and
 * unit tests exercise the same ownership/organisation/access invariants without
 * booting MySQL, Redis or the full Nest container.
 */

export const PROJECT_TRANSFER_REVOKE_REASON = 'project_transferred_atomically'

export type OrganisationAccessRole = 'owner' | 'admin' | 'viewer'
export type ProjectShareRole = 'admin' | 'viewer'

export interface TransferMembershipSnapshot {
  organisationId: string
  role: OrganisationAccessRole | string
  confirmed: boolean
}

export interface ResolveTargetOrganisationInput {
  requestedOrganisationId?: string | null
  currentOrganisationId?: string | null
  transfereeMemberships: TransferMembershipSnapshot[]
}

export interface ProjectAccessUser {
  id?: string | null
}

export interface ProjectShareAccessRow {
  user?: ProjectAccessUser | null
  confirmed?: boolean | null
  revokedAt?: Date | string | null
  role?: ProjectShareRole | string | null
}

export interface OrganisationMemberAccessRow {
  user?: ProjectAccessUser | null
  confirmed?: boolean | null
  role?: OrganisationAccessRole | string | null
}

export interface ProjectAccessSnapshot {
  admin?: ProjectAccessUser | null
  share?: ProjectShareAccessRow[] | null
  organisation?: {
    id?: string | null
    members?: OrganisationMemberAccessRow[] | null
  } | null
}

export interface ProjectListRow {
  id: string
  [key: string]: unknown
}

const isManagerRole = (role?: string | null): boolean =>
  role === 'owner' || role === 'admin'

/**
 * Resolve the organisation that should own the project after confirmation.
 *
 * An explicit target is honoured only when the transferee is a confirmed
 * organisation manager. Without an explicit target, use the transferee's unique
 * managed organisation different from the current one. Never keep the project
 * attached to the previous organisation when that would preserve the old
 * administrator's organisation-level access. When the destination is ambiguous
 * or there is no distinct managed organisation, detach the project to the
 * transferee's personal workspace.
 */
export function resolveTransferTargetOrganisationId(
  input: ResolveTargetOrganisationInput,
): string | null {
  const managedMemberships = input.transfereeMemberships.filter(
    (membership) => membership.confirmed && isManagerRole(membership.role),
  )

  if (input.requestedOrganisationId) {
    const requested = managedMemberships.find(
      (membership) =>
        membership.organisationId === input.requestedOrganisationId,
    )

    if (!requested) {
      throw new Error('TRANSFER_TARGET_ORGANISATION_FORBIDDEN')
    }

    return requested.organisationId
  }

  // Never silently retain the previous organisation: that would keep the old
  // owner's organisation-level management path alive after transfer. Prefer a
  // distinct destination and, when several distinct destinations exist, leave
  // the choice to an explicit request instead of guessing.
  const differentOrganisations = managedMemberships.filter(
    (membership) =>
      membership.organisationId !== (input.currentOrganisationId ?? null),
  )

  if (differentOrganisations.length === 1) {
    return differentOrganisations[0].organisationId
  }

  return null
}

/** Mirrors ProjectService.allowedToManage without Nest/TypeORM dependencies. */
export function projectCanManage(
  project: ProjectAccessSnapshot,
  userId: string | null | undefined,
): boolean {
  if (!userId) {
    return false
  }

  if (project.admin?.id === userId) {
    return true
  }

  const hasAdminShare = (project.share ?? []).some(
    (share) =>
      share.user?.id === userId &&
      share.confirmed === true &&
      !share.revokedAt &&
      share.role === 'admin',
  )

  if (hasAdminShare) {
    return true
  }

  return (project.organisation?.members ?? []).some(
    (member) =>
      member.user?.id === userId &&
      member.confirmed === true &&
      isManagerRole(member.role),
  )
}

/** Mirrors the membership portion of ProjectService.allowedToView. */
export function projectHasMembershipViewAccess(
  project: ProjectAccessSnapshot,
  userId: string | null | undefined,
): boolean {
  if (!userId) {
    return false
  }

  if (project.admin?.id === userId) {
    return true
  }

  const hasShare = (project.share ?? []).some(
    (share) =>
      share.user?.id === userId && share.confirmed === true && !share.revokedAt,
  )

  if (hasShare) {
    return true
  }

  return (project.organisation?.members ?? []).some(
    (member) => member.user?.id === userId && member.confirmed === true,
  )
}

/**
 * QueryBuilder joins to share/organisation collections can multiply rows.
 * The dashboard contract is one card per project primary key.
 */
export function deduplicateProjectsById<T extends ProjectListRow>(
  projects: T[],
): T[] {
  const byId = new Map<string, T>()

  for (const project of projects) {
    if (!byId.has(project.id)) {
      byId.set(project.id, project)
    }
  }

  return [...byId.values()]
}

export function isRevokedInvitation(
  invitation: { revokedAt?: Date | string | null } | null | undefined,
): boolean {
  return Boolean(invitation?.revokedAt)
}
