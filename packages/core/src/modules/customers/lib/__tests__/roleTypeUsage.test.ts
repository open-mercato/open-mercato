import { loadRoleTypeUsage } from '../roleTypeUsage'

describe('loadRoleTypeUsage', () => {
  it('counts assignments across the source organization and its descendants', async () => {
    const em = {
      find: jest.fn(async () => [
        {
          id: 'org-root',
          descendantIds: ['org-child'],
        },
      ]),
      count: jest.fn(async (entity: { name?: string }, filters: Record<string, unknown>) => {
        if (entity?.name === 'CustomerEntityRole') {
          expect(filters).toEqual(
            expect.objectContaining({
              tenantId: 'tenant-1',
              roleType: 'renewal_owner',
              organizationId: { $in: ['org-root', 'org-child'] },
            }),
          )
          return 2
        }
        expect(filters).toEqual(
          expect.objectContaining({
            tenantId: 'tenant-1',
            roleValue: 'renewal_owner',
            organizationId: { $in: ['org-root', 'org-child'] },
          }),
        )
        return 3
      }),
    }

    const usage = await loadRoleTypeUsage(em as any, {
      tenantId: 'tenant-1',
      organizationId: 'org-root',
      kind: 'person_company_role',
      value: 'renewal_owner',
    })

    expect(usage).toEqual({
      total: 5,
      ownerAssignments: 2,
      relationshipAssignments: 3,
    })
    expect(em.find).toHaveBeenCalledTimes(1)
    expect(em.count).toHaveBeenCalledTimes(2)
  })

  it('counts only staff assignments for a staff role type', async () => {
    const em = {
      find: jest.fn(async () => []),
      count: jest.fn(async (entity: { name?: string }) => (entity?.name === 'CustomerEntityRole' ? 2 : 3)),
    }

    const usage = await loadRoleTypeUsage(em as any, {
      tenantId: 'tenant-1',
      organizationId: 'org-root',
      kind: 'customer_role_type',
      value: 'account_manager',
    })

    expect(usage).toEqual({ total: 2, ownerAssignments: 2, relationshipAssignments: 0 })
  })
})
