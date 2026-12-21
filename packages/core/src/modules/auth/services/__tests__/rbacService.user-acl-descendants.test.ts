import { RbacService } from '../rbacService'
import { User, UserAcl } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'

describe('RbacService user ACL descendant organization inheritance (#7369)', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const parentOrgId = '22222222-2222-4222-8222-222222222222'
  const childOrgId = '33333333-3333-4333-8333-333333333333'
  const siblingOrgId = '44444444-4444-4444-8444-444444444444'
  const userId = '55555555-5555-4555-8555-555555555555'

  function createHarness(overrides?: { isSuperAdmin?: boolean; featuresJson?: string[]; organizationsJson?: string[] | null }) {
    const user = {
      id: userId,
      tenantId,
      organizationId: parentOrgId,
      deletedAt: null,
    }
    const userAcl = {
      id: 'acl-1',
      user: { id: userId },
      tenantId,
      isSuperAdmin: overrides?.isSuperAdmin ?? false,
      featuresJson: overrides?.featuresJson ?? ['auth.users.list', 'customers.people.view'],
      organizationsJson: overrides?.organizationsJson !== undefined ? overrides.organizationsJson : [parentOrgId],
      deletedAt: null,
    }
    const organizationsById = new Map<string, { id: string; ancestorIds: string[] }>([
      [parentOrgId, { id: parentOrgId, ancestorIds: [] }],
      [childOrgId, { id: childOrgId, ancestorIds: [parentOrgId] }],
      [siblingOrgId, { id: siblingOrgId, ancestorIds: [] }],
    ])

    const em: any = {
      fork: jest.fn(),
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User) return where.id === userId ? user : null
        if (entity === UserAcl) return userAcl
        if (entity === Organization) {
          const id = typeof where.id === 'string' ? where.id : null
          return id ? organizationsById.get(id) ?? null : null
        }
        return null
      }),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User) return [user]
        if (entity === UserAcl) return [userAcl]
        if (entity === Organization) {
          const idFilter = (where.id as { $in?: string[] } | undefined)?.$in
          if (Array.isArray(idFilter)) {
            return idFilter.map((id) => organizationsById.get(id)).filter(Boolean)
          }
          return Array.from(organizationsById.values())
        }
        return []
      }),
    }
    em.fork.mockReturnValue(em)

    const ancestorMap = new Map<string, string[]>([
      [parentOrgId, []],
      [childOrgId, [parentOrgId]],
      [siblingOrgId, []],
    ])
    const hierarchyService: OrganizationHierarchyService = {
      resolveAncestorIds: jest.fn(async ({ organizationId }: { tenantId: string; organizationId: string }) => {
        return ancestorMap.get(organizationId) ?? null
      }),
    } as unknown as OrganizationHierarchyService

    const service = new RbacService(em, undefined, hierarchyService)
    return { service, em, hierarchyService }
  }

  it('grants features in a descendant child organization when user ACL is restricted to the parent', async () => {
    const { service, em } = createHarness()

    await expect(
      service.userHasAllFeatures(userId, ['auth.users.list'], { tenantId, organizationId: parentOrgId }),
    ).resolves.toBe(true)
    await expect(
      service.userHasAllFeatures(userId, ['auth.users.list', 'customers.people.view'], { tenantId, organizationId: childOrgId }),
    ).resolves.toBe(true)
    await expect(
      service.userHasAllFeatures(userId, ['auth.users.list'], { tenantId, organizationId: siblingOrgId }),
    ).resolves.toBe(false)

    await expect(
      service.userHasAllFeaturesWithEntityManager(em, userId, ['auth.users.list'], { tenantId, organizationId: childOrgId }),
    ).resolves.toBe(true)
    await expect(
      service.userHasAllFeaturesWithEntityManager(em, userId, ['auth.users.list'], { tenantId, organizationId: siblingOrgId }),
    ).resolves.toBe(false)

    await expect(
      service.getGrantedFeatures(userId, { tenantId, organizationId: childOrgId }),
    ).resolves.toEqual(['auth.users.list', 'customers.people.view'])
    await expect(
      service.getGrantedFeatures(userId, { tenantId, organizationId: siblingOrgId }),
    ).resolves.toEqual([])
    await expect(
      service.getGrantedFeaturesWithEntityManager(em, userId, { tenantId, organizationId: childOrgId }),
    ).resolves.toEqual(['auth.users.list', 'customers.people.view'])
  })

  it('includes descendant child organizations in organization ACL projections', async () => {
    const { service } = createHarness()

    const orgAcls = await service.loadOrganizationAcls(userId, tenantId, [parentOrgId, childOrgId, siblingOrgId])
    expect(orgAcls.has(parentOrgId)).toBe(true)
    expect(orgAcls.has(childOrgId)).toBe(true)
    expect(orgAcls.get(childOrgId)?.organizations).toContain(childOrgId)
    expect(orgAcls.has(siblingOrgId)).toBe(false)

    const featureAccess = await service.resolveFeatureOrganizationAccess(userId, ['auth.users.list'], { tenantId })
    expect(featureAccess.unrestricted).toBe(false)
    expect(featureAccess.filterOrganizationIds([
      { id: parentOrgId, ancestorIds: [] },
      { id: childOrgId, ancestorIds: [parentOrgId] },
      { id: siblingOrgId, ancestorIds: [] },
    ])).toEqual([parentOrgId, childOrgId])
  })

  it('retains the 0.9 home-tenant super-admin bypass for all organization projections', async () => {
    const { service } = createHarness({ isSuperAdmin: true, featuresJson: [], organizationsJson: [parentOrgId] })
    const orgAcls = await service.loadOrganizationAcls(userId, tenantId, [parentOrgId, childOrgId, siblingOrgId])
    for (const id of [parentOrgId, childOrgId, siblingOrgId]) {
      expect(orgAcls.get(id)?.isSuperAdmin).toBe(true)
    }
    const featureAccess = await service.resolveFeatureOrganizationAccess(userId, ['auth.users.list'], { tenantId })
    expect(featureAccess.unrestricted).toBe(true)
  })

  it('keeps parent-restricted wildcard user ACL scoped to parent and descendants without leaking into sibling orgs', async () => {
    const { service } = createHarness({ isSuperAdmin: false, featuresJson: ['*'], organizationsJson: [parentOrgId] })

    await expect(
      service.userHasAllFeatures(userId, ['auth.users.list'], { tenantId, organizationId: childOrgId }),
    ).resolves.toBe(true)
    await expect(
      service.userHasAllFeatures(userId, ['auth.users.list'], { tenantId, organizationId: siblingOrgId }),
    ).resolves.toBe(false)

    const orgAcls = await service.loadOrganizationAcls(userId, tenantId, [parentOrgId, childOrgId, siblingOrgId])
    expect(orgAcls.has(parentOrgId)).toBe(true)
    expect(orgAcls.has(childOrgId)).toBe(true)
    expect(orgAcls.has(siblingOrgId)).toBe(false)

    const featureAccess = await service.resolveFeatureOrganizationAccess(userId, ['auth.users.list'], { tenantId })
    expect(featureAccess.unrestricted).toBe(false)
    expect(featureAccess.filterOrganizationIds([
      { id: parentOrgId, ancestorIds: [] },
      { id: childOrgId, ancestorIds: [parentOrgId] },
      { id: siblingOrgId, ancestorIds: [] },
    ])).toEqual([parentOrgId, childOrgId])
  })
})
