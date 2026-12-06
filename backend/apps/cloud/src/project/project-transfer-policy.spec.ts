import {
  deduplicateProjectsById,
  isRevokedInvitation,
  projectCanManage,
  projectHasMembershipViewAccess,
  resolveTransferTargetOrganisationId,
} from './project-transfer-policy'

describe('project transfer atomic policy', () => {
  it('uses an explicit destination organisation only for a confirmed manager', () => {
    const memberships = [
      {
        organisationId: 'org-new',
        role: 'admin',
        confirmed: true,
      },
      {
        organisationId: 'org-viewer',
        role: 'viewer',
        confirmed: true,
      },
    ]

    expect(
      resolveTransferTargetOrganisationId({
        requestedOrganisationId: 'org-new',
        currentOrganisationId: 'org-old',
        transfereeMemberships: memberships,
      }),
    ).toBe('org-new')

    expect(() =>
      resolveTransferTargetOrganisationId({
        requestedOrganisationId: 'org-viewer',
        currentOrganisationId: 'org-old',
        transfereeMemberships: memberships,
      }),
    ).toThrow('TRANSFER_TARGET_ORGANISATION_FORBIDDEN')
  })

  it('moves to the unique different managed organisation and otherwise uses the personal workspace', () => {
    expect(
      resolveTransferTargetOrganisationId({
        currentOrganisationId: 'org-old',
        transfereeMemberships: [
          { organisationId: 'org-old', role: 'owner', confirmed: true },
          { organisationId: 'org-new', role: 'admin', confirmed: true },
        ],
      }),
    ).toBe('org-new')

    expect(
      resolveTransferTargetOrganisationId({
        currentOrganisationId: 'org-old',
        transfereeMemberships: [
          { organisationId: 'org-old', role: 'owner', confirmed: true },
        ],
      }),
    ).toBeNull()

    expect(
      resolveTransferTargetOrganisationId({
        currentOrganisationId: 'org-old',
        transfereeMemberships: [
          { organisationId: 'org-a', role: 'owner', confirmed: true },
          { organisationId: 'org-b', role: 'admin', confirmed: true },
        ],
      }),
    ).toBeNull()
  })

  it('grants management through owner, active admin share and confirmed organisation manager roles', () => {
    expect(projectCanManage({ admin: { id: 'new-owner' } }, 'new-owner')).toBe(
      true,
    )

    expect(
      projectCanManage(
        {
          share: [
            {
              user: { id: 'share-admin' },
              role: 'admin',
              confirmed: true,
            },
          ],
        },
        'share-admin',
      ),
    ).toBe(true)

    expect(
      projectCanManage(
        {
          organisation: {
            id: 'org-new',
            members: [
              {
                user: { id: 'org-admin' },
                role: 'admin',
                confirmed: true,
              },
            ],
          },
        },
        'org-admin',
      ),
    ).toBe(true)
  })

  it('denies management after a share or invitation grant is soft-revoked', () => {
    const snapshot = {
      admin: { id: 'new-owner' },
      share: [
        {
          user: { id: 'old-admin' },
          role: 'admin',
          confirmed: false,
          revokedAt: new Date('2026-12-07T00:00:00Z'),
        },
        {
          user: { id: 'revoked-viewer' },
          role: 'viewer',
          confirmed: true,
          revokedAt: new Date('2026-12-07T00:00:00Z'),
        },
      ],
      organisation: {
        id: 'org-old',
        members: [
          {
            user: { id: 'old-admin' },
            role: 'owner',
            confirmed: false,
          },
        ],
      },
    }

    expect(projectCanManage(snapshot, 'old-admin')).toBe(false)
    expect(projectHasMembershipViewAccess(snapshot, 'revoked-viewer')).toBe(
      false,
    )
    expect(isRevokedInvitation({ revokedAt: new Date() })).toBe(true)
    expect(isRevokedInvitation({ revokedAt: null })).toBe(false)
  })

  it('deduplicates joined project rows by primary key while preserving first row', () => {
    const projects = [
      { id: 'P1', name: 'Same project', joinRow: 1 },
      { id: 'P1', name: 'Same project', joinRow: 2 },
      { id: 'P2', name: 'Other project', joinRow: 1 },
    ]

    expect(
      deduplicateProjectsById(projects).map((project) => project.id),
    ).toEqual(['P1', 'P2'])
    expect(deduplicateProjectsById(projects)[0].joinRow).toBe(1)
  })
})
