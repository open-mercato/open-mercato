import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { User, UserAcl } from '@open-mercato/core/modules/auth/data/entities'

function createMockEm() {
  const mockEm = {
    findOne: jest.fn(),
    find: jest.fn(),
    fork: jest.fn(),
  }
  mockEm.fork.mockReturnValue(mockEm)
  return mockEm
}

describe('RbacService cross-tenant cache invalidation', () => {
  const superadminTenant = '11111111-1111-4111-8111-111111111111'
  const targetTenant = '22222222-2222-4222-8222-222222222222'
  const targetOrg = '33333333-3333-4333-8333-333333333333'
  const targetUserId = '44444444-4444-4444-8444-444444444444'

  it('evicts target-tenant cached user ACL when invalidated from another tenant context', async () => {
    const em = createMockEm()
    const cache = createCacheService({ strategy: 'memory' })
    const organizationHierarchyService = { resolveAncestorIds: jest.fn().mockResolvedValue([]) }
    const service = new RbacService(em as never, cache, organizationHierarchyService)

    let currentFeatures = ['customers.deals.view']
    em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === User && where.id === targetUserId) {
        return { id: targetUserId, tenantId: targetTenant, organizationId: targetOrg }
      }
      if (entity === UserAcl && where.tenantId === targetTenant) {
        return {
          isSuperAdmin: false,
          featuresJson: currentFeatures,
          organizationsJson: [targetOrg],
        }
      }
      return null
    })
    em.find.mockResolvedValue([])

    const initialAcl = await runWithCacheTenant(targetTenant, () =>
      service.loadAcl(targetUserId, { tenantId: targetTenant, organizationId: targetOrg }),
    )
    expect(initialAcl.features).toEqual(['customers.deals.view'])

    // Simulate a superadmin in superadminTenant revoking customers.deals.view on targetUserId in targetTenant
    currentFeatures = ['customers.people.view']
    await runWithCacheTenant(superadminTenant, () =>
      service.invalidateUserCache(targetUserId, targetTenant),
    )

    const refreshedAcl = await runWithCacheTenant(targetTenant, () =>
      service.loadAcl(targetUserId, { tenantId: targetTenant, organizationId: targetOrg }),
    )
    expect(refreshedAcl.features).toEqual(['customers.people.view'])
  })

  it('evicts target-tenant cached user ACL when invalidated without an ambient cache tenant', async () => {
    const em = createMockEm()
    const cache = createCacheService({ strategy: 'memory' })
    const organizationHierarchyService = { resolveAncestorIds: jest.fn().mockResolvedValue([]) }
    const service = new RbacService(em as never, cache, organizationHierarchyService)

    let currentFeatures = ['ledger.accounts.view']
    em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === User && where.id === targetUserId) {
        return { id: targetUserId, tenantId: targetTenant, organizationId: targetOrg }
      }
      if (entity === UserAcl && where.tenantId === targetTenant) {
        return {
          isSuperAdmin: false,
          featuresJson: currentFeatures,
          organizationsJson: [targetOrg],
        }
      }
      return null
    })
    em.find.mockResolvedValue([])

    const before = await runWithCacheTenant(targetTenant, () =>
      service.loadAcl(targetUserId, { tenantId: targetTenant, organizationId: targetOrg }),
    )
    expect(before.features).toEqual(['ledger.accounts.view'])

    currentFeatures = ['ledger.accounts.view', 'ledger.reports.view']
    await service.invalidateUserCache(targetUserId, targetTenant)

    const after = await runWithCacheTenant(targetTenant, () =>
      service.loadAcl(targetUserId, { tenantId: targetTenant, organizationId: targetOrg }),
    )
    expect(after.features).toEqual(['ledger.accounts.view', 'ledger.reports.view'])
  })

  it('evicts target-tenant organization-tagged RBAC entries when tenantId is provided', async () => {
    const em = createMockEm()
    const cache = createCacheService({ strategy: 'memory' })
    const organizationHierarchyService = { resolveAncestorIds: jest.fn().mockResolvedValue([]) }
    const service = new RbacService(em as never, cache, organizationHierarchyService)

    let currentFeatures = ['sales.orders.view']
    em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === User && where.id === targetUserId) {
        return { id: targetUserId, tenantId: targetTenant, organizationId: targetOrg }
      }
      if (entity === UserAcl && where.tenantId === targetTenant) {
        return {
          isSuperAdmin: false,
          featuresJson: currentFeatures,
          organizationsJson: [targetOrg],
        }
      }
      return null
    })
    em.find.mockResolvedValue([])

    const before = await runWithCacheTenant(targetTenant, () =>
      service.loadAcl(targetUserId, { tenantId: targetTenant, organizationId: targetOrg }),
    )
    expect(before.features).toEqual(['sales.orders.view'])

    currentFeatures = ['sales.orders.view', 'sales.orders.manage']
    await runWithCacheTenant(superadminTenant, () =>
      service.invalidateOrganizationCache(targetOrg, targetTenant),
    )

    const after = await runWithCacheTenant(targetTenant, () =>
      service.loadAcl(targetUserId, { tenantId: targetTenant, organizationId: targetOrg }),
    )
    expect(after.features).toEqual(['sales.orders.view', 'sales.orders.manage'])
  })

  it('preserves 1-argument invalidateUserCache eviction for current and global cache tenants', async () => {
    const em = createMockEm()
    const cache = createCacheService({ strategy: 'memory' })
    const organizationHierarchyService = { resolveAncestorIds: jest.fn().mockResolvedValue([]) }
    const service = new RbacService(em as never, cache, organizationHierarchyService)

    let currentFeatures = ['customers.deals.view']
    em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === User && where.id === targetUserId) {
        return { id: targetUserId, tenantId: targetTenant, organizationId: targetOrg }
      }
      if (entity === UserAcl && where.tenantId === targetTenant) {
        return {
          isSuperAdmin: false,
          featuresJson: currentFeatures,
          organizationsJson: [targetOrg],
        }
      }
      return null
    })
    em.find.mockResolvedValue([])

    await runWithCacheTenant(targetTenant, async () => {
      const first = await service.loadAcl(targetUserId, { tenantId: targetTenant, organizationId: targetOrg })
      expect(first.features).toEqual(['customers.deals.view'])

      currentFeatures = ['customers.people.view']
      await service.invalidateUserCache(targetUserId)

      const second = await service.loadAcl(targetUserId, { tenantId: targetTenant, organizationId: targetOrg })
      expect(second.features).toEqual(['customers.people.view'])
    })
  })
})
