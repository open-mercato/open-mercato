import { asValue, createContainer } from 'awilix'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { User, UserRole, RoleAcl, UserAcl, Role } from '@open-mercato/core/modules/auth/data/entities'
import { resolveProgressListViewer } from '@open-mercato/core/modules/progress/api/jobPermissions'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { createMemoryStrategy } from '@open-mercato/cache'
import type { CacheStrategy } from '@open-mercato/cache'
import * as enabledModulesRegistry from '@open-mercato/shared/security/enabledModulesRegistry'
import * as featurePolicy from '@open-mercato/shared/security/featurePolicy'
import {
  applyAclFeatureOverrides,
  resetModuleContractOverridesForTests,
} from '@open-mercato/shared/modules/overrides'
import {
  buildOrgScopeUserCacheTag,
  buildOrgScopeTenantCacheTag,
  resolveFeatureScopedOrganizationIds,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  isReadReplicaEligible,
  registerReadReplicaRouter,
  withReadReplica,
} from '@open-mercato/shared/lib/db/read-routing'

// Minimal mock of MikroORM EntityManager surface used by RbacService
type MockEm = {
  findOne: jest.Mock<any, any>
  find: jest.Mock<any, any>
  fork: jest.Mock<any, any>
}

function createMockEm(): MockEm {
  const mockEm: MockEm = {
    findOne: jest.fn(),
    find: jest.fn(),
    fork: jest.fn(),
  }
  // fork() should return the same mock instance for testing purposes
  mockEm.fork.mockReturnValue(mockEm)
  return mockEm
}

describe('RbacService', () => {
  let em: MockEm
  let service: RbacService
  let cache: CacheStrategy
  let organizationHierarchyService: { resolveAncestorIds: jest.Mock }
  const callsForScopes = (scopeCount: number): number => {
    if (scopeCount <= 0) return 0
    return 3 + 2 * (scopeCount - 1)
  }
  const baseUser: Partial<User> = {
    id: 'user-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  }

  beforeEach(() => {
    em = createMockEm()
    cache = createMemoryStrategy()
    organizationHierarchyService = { resolveAncestorIds: jest.fn().mockResolvedValue([]) }
    service = new RbacService(em as any, cache, organizationHierarchyService)
    jest.clearAllMocks()
  })

  afterEach(() => {
    resetModuleContractOverridesForTests()
    jest.restoreAllMocks()
  })

  describe('transaction-bound ACL resolution', () => {
    it('uses only the caller-supplied EntityManager and never forks the service manager', async () => {
      const transactionalEm = createMockEm()
      transactionalEm.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User && where.id === baseUser.id) return baseUser
        if (entity === UserAcl && where.tenantId === baseUser.tenantId) {
          return {
            isSuperAdmin: false,
            featuresJson: ['auth.users.edit'],
            organizationsJson: ['org-1'],
          }
        }
        return null
      })
      transactionalEm.find.mockResolvedValue([])

      await expect(service.loadAclWithEntityManager(
        transactionalEm as never,
        baseUser.id!,
        { tenantId: baseUser.tenantId!, organizationId: null },
      )).resolves.toEqual({
        isSuperAdmin: false,
        features: ['auth.users.edit'],
        organizations: ['org-1'],
      })
      await expect(service.getGrantedFeaturesWithEntityManager(
        transactionalEm as never,
        baseUser.id!,
        { tenantId: baseUser.tenantId!, organizationId: 'org-1' },
      )).resolves.toEqual(['auth.users.edit'])

      expect(em.fork).not.toHaveBeenCalled()
      expect(em.find).not.toHaveBeenCalled()
      expect(em.findOne).not.toHaveBeenCalled()
      expect(transactionalEm.fork).not.toHaveBeenCalled()
    })

    it('treats an empty role organization list as deny-all for API keys on the supplied EntityManager', async () => {
      const transactionalEm = createMockEm()
      transactionalEm.findOne.mockImplementation(async (entity: unknown) => entity === ApiKey ? {
        id: 'key-empty-organizations',
        tenantId: 'tenant-1',
        organizationId: null,
        rolesJson: ['role-a'],
        deletedAt: null,
      } : null)
      transactionalEm.find.mockImplementation(async (entity: unknown) => entity === RoleAcl ? [{
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        featuresJson: ['documents.view'],
        organizationsJson: [],
      }] : [])

      await expect(service.loadAclWithEntityManager(
        transactionalEm as never,
        'api_key:key-empty-organizations',
        { tenantId: 'tenant-1', organizationId: null },
      )).resolves.toEqual({
        isSuperAdmin: false,
        features: [],
        organizations: [],
      })

      expect(em.fork).not.toHaveBeenCalled()
      expect(em.find).not.toHaveBeenCalled()
      expect(em.findOne).not.toHaveBeenCalled()
      expect(transactionalEm.fork).not.toHaveBeenCalled()
    })

    it.each([
      {
        name: 'expiry',
        key: { rolesJson: ['role-a'], expiresAt: new Date(Date.now() - 1_000), deletedAt: null },
        roleAcls: [{ featuresJson: ['auth.users.edit'], organizationsJson: null }],
      },
      {
        name: 'role removal',
        key: { rolesJson: [], expiresAt: null, deletedAt: null },
        roleAcls: [{ featuresJson: ['auth.users.edit'], organizationsJson: null }],
      },
      {
        name: 'ACL revocation',
        key: { rolesJson: ['role-a'], expiresAt: null, deletedAt: null },
        roleAcls: [{ featuresJson: [], organizationsJson: null }],
      },
    ])('fails closed on API-key $name in the supplied transaction snapshot', async ({ key, roleAcls }) => {
      const transactionalEm = createMockEm()
      transactionalEm.findOne.mockImplementation(async (entity: unknown) => entity === ApiKey ? {
        id: 'key-revoked',
        tenantId: 'tenant-1',
        organizationId: null,
        ...key,
      } : null)
      transactionalEm.find.mockImplementation(async (entity: unknown) => entity === RoleAcl ? roleAcls : [])

      await expect(service.getGrantedFeaturesWithEntityManager(
        transactionalEm as never,
        'api_key:key-revoked',
        { tenantId: 'tenant-1', organizationId: null },
      )).resolves.toEqual([])
    })

    it('reads only the requested organization hierarchy row through the supplied EntityManager', async () => {
      const transactionalEm = createMockEm()
      const role = { id: 'role-a', tenantId: 'tenant-1' }
      transactionalEm.findOne.mockImplementation(async (entity: unknown) => {
        if (entity === UserAcl) return null
        if (entity === User) return baseUser
        if (entity === Organization) return { id: 'org-1', ancestorIds: ['org-parent'] }
        return null
      })
      transactionalEm.find.mockImplementation(async (entity: unknown) => {
        if (entity === UserRole) return [{ role }]
        if (entity === RoleAcl) return [{
          role,
          tenantId: 'tenant-1',
          isSuperAdmin: false,
          featuresJson: ['auth.users.edit'],
          organizationsJson: ['org-parent'],
        }]
        return []
      })

      await expect(service.loadAclWithEntityManager(
        transactionalEm as never,
        baseUser.id!,
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )).resolves.toEqual({
        isSuperAdmin: false,
        features: ['auth.users.edit'],
        organizations: ['org-parent', 'org-1'],
      })

      expect(transactionalEm.findOne).toHaveBeenCalledWith(
        Organization,
        { id: 'org-1', tenant: 'tenant-1', deletedAt: null },
        { fields: ['id', 'ancestorIds'] },
      )
      expect(transactionalEm.find).not.toHaveBeenCalledWith(
        Organization,
        expect.anything(),
        expect.anything(),
      )
      expect(em.fork).not.toHaveBeenCalled()
    })

    it('loads the user outside the caller\'s identity map so a sealed instance never stays in it (D52)', async () => {
      const transactionalEm = createMockEm()
      transactionalEm.findOne.mockImplementation(async (entity: unknown) => {
        if (entity === User) return baseUser
        return null
      })
      transactionalEm.find.mockResolvedValue([])

      await service.loadAclWithEntityManager(
        transactionalEm as never,
        baseUser.id!,
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )

      expect(transactionalEm.findOne).toHaveBeenCalledWith(
        User,
        { id: baseUser.id },
        expect.objectContaining({ disableIdentityMap: true }),
      )
    })

    it('treats an organization outside the tenant as an empty organization scope', async () => {
      const transactionalEm = createMockEm()
      const role = { id: 'role-a', tenantId: 'tenant-1' }
      transactionalEm.findOne.mockImplementation(async (entity: unknown) => {
        if (entity === UserAcl) return null
        if (entity === User) return baseUser
        return null
      })
      transactionalEm.find.mockImplementation(async (entity: unknown) => {
        if (entity === UserRole) return [{ role }]
        if (entity === RoleAcl) return [{
          role,
          tenantId: 'tenant-1',
          isSuperAdmin: false,
          featuresJson: ['auth.users.edit'],
          organizationsJson: ['org-unknown'],
        }]
        return []
      })

      const acl = await service.loadAclWithEntityManager(
        transactionalEm as never,
        baseUser.id!,
        { tenantId: 'tenant-1', organizationId: 'org-unknown' },
      )

      expect(acl.features).toEqual([])
    })
  })

  describe('delegated API-key ACL ceilings', () => {
    let ownerFeatures: string[]
    let ownerOrganizations: string[] | null
    let ownerExists: boolean
    let ownerRoleIds: string[]
    let key: Partial<ApiKey>

    beforeEach(() => {
      ownerFeatures = ['customers.people.view']
      ownerOrganizations = ['org-1']
      ownerExists = true
      ownerRoleIds = ['role-broad']
      key = {
        id: 'delegated-key', tenantId: 'tenant-1', organizationId: null,
        rolesJson: ['role-broad'], sessionUserId: baseUser.id,
      }
      em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === ApiKey) return key
        if (entity === User) return ownerExists && where.tenantId !== 'tenant-foreign' ? baseUser : null
        if (entity === Organization) return { id: where.id, ancestorIds: [] }
        if (entity === UserAcl && where.isSuperAdmin !== true) {
          return { isSuperAdmin: false, featuresJson: ownerFeatures, organizationsJson: ownerOrganizations }
        }
        return null
      })
      em.find.mockImplementation(async (entity: unknown) => entity === UserRole
        ? ownerRoleIds.map((roleId) => ({ role: { id: roleId } }))
        : entity === RoleAcl ? [{
        featuresJson: ['customers.*'], organizationsJson: null, isSuperAdmin: false,
      }] : [])
    })

    it.each([null, 'sess_test'])('caps persistent and session keys on cold and warm caches (%s)', async (sessionTokenHash) => {
      key.sessionTokenHash = sessionTokenHash
      for (const organizationId of ['org-1', 'org-2']) {
        const scope = { tenantId: 'tenant-1', organizationId }
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await expect(service.userHasAllFeatures(baseUser.id!, ['customers.people.view'], scope))
            .resolves.toBe(organizationId === 'org-1')
          await expect(service.userHasAllFeatures(baseUser.id!, ['customers.people.manage'], scope))
            .resolves.toBe(false)
          await expect(service.userHasAllFeatures('api_key:delegated-key', ['customers.people.view'], scope))
            .resolves.toBe(organizationId === 'org-1')
          await expect(service.userHasAllFeatures('api_key:delegated-key', ['customers.people.manage'], scope))
            .resolves.toBe(false)
        }
      }
    })

    it('rechecks issued owner roles while applying the delegated ceiling', async () => {
      const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
      await expect(service.userHasAllFeatures('api_key:delegated-key', ownerFeatures, scope)).resolves.toBe(true)
      ownerRoleIds = ['role-added-after-issuance']
      await expect(service.userHasAllFeatures('api_key:delegated-key', ownerFeatures, scope)).resolves.toBe(false)
      await expect(service.loadAclWithEntityManager(em as never, 'api_key:delegated-key', scope))
        .resolves.toMatchObject({ isSuperAdmin: false, features: [] })
      const access = await service.resolveFeatureOrganizationAccess('api_key:delegated-key', ownerFeatures, { tenantId: 'tenant-1' })
      expect(access.unrestricted).toBe(false)
      expect(access.filterOrganizationIds([{ id: 'org-1' }])).toEqual([])
    })

    it('evicts the key ceiling when the owner ACL changes', async () => {
      const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
      await expect(service.userHasAllFeatures('api_key:delegated-key', ownerFeatures, scope)).resolves.toBe(true)
      ownerFeatures = []
      ownerOrganizations = []
      await service.invalidateUserCache(baseUser.id!)
      await expect(service.userHasAllFeatures('api_key:delegated-key', ['customers.people.view'], scope)).resolves.toBe(false)
    })

    it('tags inferred tenant scopes for resolved-tenant ACL invalidation', async () => {
      const scope = { tenantId: null, organizationId: 'org-1' }
      await expect(service.userHasAllFeatures('api_key:delegated-key', ownerFeatures, scope)).resolves.toBe(true)
      em.find.mockImplementation(async (entity: unknown) => entity === UserRole
        ? ownerRoleIds.map((roleId) => ({ role: { id: roleId } }))
        : entity === RoleAcl ? [{
        featuresJson: [], organizationsJson: null, isSuperAdmin: false,
      }] : [])
      await service.invalidateTenantCache('tenant-1')
      await expect(service.userHasAllFeatures('api_key:delegated-key', ['customers.people.view'], scope)).resolves.toBe(false)
    })

    it('does not expose MCP features outside the owner organization allowlist', async () => {
      await expect(service.loadAcl('api_key:delegated-key', {
        tenantId: 'tenant-1', organizationId: 'org-2',
      })).resolves.toEqual({ isSuperAdmin: false, features: [], organizations: ['org-1'] })
    })

    it.each([
      [['customers.*'], ['customers.people.*'], ['customers.people.*']],
      [['customers.people.view'], ['customers.*'], ['customers.people.view']],
      [['*'], ['customers.people.view'], ['customers.people.view']],
    ])('intersects wildcard grants without widening either principal (%j, %j)', async (keyFeatures, userFeatures, expected) => {
      ownerFeatures = userFeatures
      em.find.mockImplementation(async (entity: unknown) => entity === UserRole
        ? ownerRoleIds.map((roleId) => ({ role: { id: roleId } }))
        : entity === RoleAcl ? [{
        featuresJson: keyFeatures, organizationsJson: null, isSuperAdmin: false,
      }] : [])
      const acl = await service.loadAcl('api_key:delegated-key', { tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(acl.features).toEqual(expected)
    })

    it('caps a scoped super-admin role by the non-super owner ACL', async () => {
      em.find.mockImplementation(async (entity: unknown) => entity === UserRole
        ? ownerRoleIds.map((roleId) => ({ role: { id: roleId } }))
        : entity === RoleAcl ? [{
        featuresJson: [], organizationsJson: ['org-1'], isSuperAdmin: true,
      }] : [])
      const acl = await service.loadAcl('api_key:delegated-key', { tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(acl).toEqual({ isSuperAdmin: false, features: ownerFeatures, organizations: ['org-1'] })
    })

    it('ignores legacy role-only cache entries', async () => {
      await cache.set('rbac:api_key:delegated-key:tenant-1:org-1', {
        isSuperAdmin: true, features: ['*'], organizations: null,
      })
      await expect(service.userHasAllFeatures('api_key:delegated-key', ['customers.people.manage'], {
        tenantId: 'tenant-1', organizationId: 'org-1',
      })).resolves.toBe(false)
    })

    it('uses only the supplied EntityManager for the owner ceiling', async () => {
      await expect(service.loadAclWithEntityManager(em as never, 'api_key:delegated-key', {
        tenantId: 'tenant-1', organizationId: 'org-1',
      })).resolves.toEqual({ isSuperAdmin: false, features: ownerFeatures, organizations: ownerOrganizations })
      expect(em.fork).not.toHaveBeenCalled()
    })

    it('intersects organization projections and invalidates them with the owner', async () => {
      const candidates = [{ id: 'org-1' }, { id: 'org-2' }]
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const access = await service.resolveFeatureOrganizationAccess('api_key:delegated-key', ownerFeatures, { tenantId: 'tenant-1' })
        expect(access.unrestricted).toBe(false)
        expect(access.filterOrganizationIds(candidates)).toEqual(['org-1'])
      }
      ownerOrganizations = ['org-2']
      await service.invalidateUserCache(baseUser.id!)
      const access = await service.resolveFeatureOrganizationAccess('api_key:delegated-key', ownerFeatures, { tenantId: 'tenant-1' })
      expect(access.filterOrganizationIds(candidates)).toEqual(['org-2'])
      const denied = await service.resolveFeatureOrganizationAccess('api_key:delegated-key', ['customers.people.manage'], { tenantId: 'tenant-1' })
      expect(denied.filterOrganizationIds(candidates)).toEqual([])
    })

    it('denies deleted or foreign-tenant owners', async () => {
      ownerExists = false
      await expect(service.loadAcl('api_key:delegated-key', { tenantId: 'tenant-1', organizationId: null }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
      ownerExists = true
      await expect(service.loadAclWithEntityManager(em as never, 'api_key:delegated-key', { tenantId: 'tenant-foreign', organizationId: null }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
    })

    it('keeps unbound machine-key role grants independent of the creator ACL', async () => {
      key.sessionUserId = null
      key.actingUserId = null
      key.createdBy = baseUser.id
      await expect(service.userHasAllFeatures('api_key:delegated-key', ['customers.people.manage'], {
        tenantId: 'tenant-1', organizationId: 'org-2',
      })).resolves.toBe(true)
    })

    describe('actingUserId-bound one-time keys (#13909)', () => {
      beforeEach(() => {
        key.sessionUserId = null
        key.sessionTokenHash = null
        key.actingUserId = baseUser.id
        ownerFeatures = ['workflows.*']
        ownerOrganizations = ['org-1']
        em.find.mockImplementation(async (entity: unknown) => entity === UserRole
          ? ownerRoleIds.map((roleId) => ({ role: { id: roleId } }))
          : entity === RoleAcl ? [{
            featuresJson: ['auth.*', 'workflows.*', 'customers.*'],
            organizationsJson: null,
            isSuperAdmin: false,
          }] : [])
      })

      it('caps features and organizations by the acting user personal ACL on cold and warm caches', async () => {
        key.organizationId = 'org-1'
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await expect(service.userHasAllFeatures('api_key:delegated-key', ['auth.users.list'], {
            tenantId: 'tenant-1', organizationId: 'org-1',
          })).resolves.toBe(false)
          await expect(service.userHasAllFeatures('api_key:delegated-key', ['workflows.definitions.view'], {
            tenantId: 'tenant-1', organizationId: 'org-1',
          })).resolves.toBe(true)
          await expect(service.loadAclWithEntityManager(em as never, 'api_key:delegated-key', {
            tenantId: 'tenant-1', organizationId: 'org-1',
          })).resolves.toEqual({
            isSuperAdmin: false,
            features: ['workflows.*'],
            organizations: ['org-1'],
          })
        }

        // Disallowed organization is denied even for an allowed feature
        key.organizationId = 'org-2'
        await expect(service.userHasAllFeatures('api_key:delegated-key', ['workflows.definitions.view'], {
          tenantId: 'tenant-1', organizationId: 'org-2',
        })).resolves.toBe(false)
        await expect(service.loadAcl('api_key:delegated-key', {
          tenantId: 'tenant-1', organizationId: 'org-2',
        })).resolves.toEqual({
          isSuperAdmin: false,
          features: [],
          organizations: [],
        })

        // Feature-organization projection and access filter also apply the acting user ceiling
        key.organizationId = null
        const candidates = [{ id: 'org-1' }, { id: 'org-2' }]
        const allowedAccess = await service.resolveFeatureOrganizationAccess(
          'api_key:delegated-key',
          ['workflows.definitions.view'],
          { tenantId: 'tenant-1' },
        )
        expect(allowedAccess.unrestricted).toBe(false)
        expect(allowedAccess.filterOrganizationIds(candidates)).toEqual(['org-1'])

        const deniedAccess = await service.resolveFeatureOrganizationAccess(
          'api_key:delegated-key',
          ['auth.users.list'],
          { tenantId: 'tenant-1' },
        )
        expect(deniedAccess.filterOrganizationIds(candidates)).toEqual([])
      })

      it('leaves users without a personal UserAcl with their full role grants unchanged', async () => {
        key.organizationId = 'org-1'
        em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
          if (entity === ApiKey) return key
          if (entity === User) return ownerExists && where.tenantId !== 'tenant-foreign' ? baseUser : null
          if (entity === Organization) return { id: where.id, ancestorIds: [] }
          if (entity === UserAcl) return null
          return null
        })

        await expect(service.userHasAllFeatures('api_key:delegated-key', ['auth.users.list'], {
          tenantId: 'tenant-1', organizationId: 'org-1',
        })).resolves.toBe(true)
        await expect(service.userHasAllFeatures('api_key:delegated-key', ['workflows.definitions.view'], {
          tenantId: 'tenant-1', organizationId: 'org-1',
        })).resolves.toBe(true)
      })

      it('reflects tightened acting-user UserAcl immediately without serving stale API-key cache', async () => {
        key.organizationId = 'org-1'
        await expect(service.userHasAllFeatures('api_key:delegated-key', ['workflows.definitions.view'], {
          tenantId: 'tenant-1', organizationId: 'org-1',
        })).resolves.toBe(true)

        ownerFeatures = []
        ownerOrganizations = []
        await service.invalidateUserCache(baseUser.id!)

        await expect(service.userHasAllFeatures('api_key:delegated-key', ['workflows.definitions.view'], {
          tenantId: 'tenant-1', organizationId: 'org-1',
        })).resolves.toBe(false)
      })

      it.each([
        { label: 'blank actingUserId', patch: { actingUserId: '   ' } },
        { label: 'conflicting sessionUserId and actingUserId', patch: { sessionUserId: 'other-user', actingUserId: baseUser.id } },
      ])('fails closed on $label', async ({ patch }) => {
        Object.assign(key, patch)
        await expect(service.loadAcl('api_key:delegated-key', {
          tenantId: 'tenant-1', organizationId: 'org-1',
        })).resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
        const access = await service.resolveFeatureOrganizationAccess(
          'api_key:delegated-key',
          ['workflows.definitions.view'],
          { tenantId: 'tenant-1' },
        )
        expect(access.filterOrganizationIds([{ id: 'org-1' }])).toEqual([])
      })

      it('fails closed when the acting user is deleted or in a foreign tenant', async () => {
        ownerExists = false
        await expect(service.loadAcl('api_key:delegated-key', {
          tenantId: 'tenant-1', organizationId: 'org-1',
        })).resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })

        ownerExists = true
        await expect(service.loadAclWithEntityManager(em as never, 'api_key:delegated-key', {
          tenantId: 'tenant-foreign', organizationId: 'org-1',
        })).resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
      })
    })
  })

  describe('loadAcl', () => {
    it('returns empty ACL for unknown user', async () => {
      em.findOne.mockImplementation(async (entity: any) => {
        if (entity === User) return null
        return null
      })

      const acl = await service.loadAcl('missing', { tenantId: null, organizationId: null })
      expect(acl).toEqual({ isSuperAdmin: false, features: [], organizations: null })
    })

    it('prioritizes per-user ACL when present for tenant', async () => {
      const uacl: Partial<UserAcl> = {
        isSuperAdmin: false,
        featuresJson: ['entities.records.view', 'example.*'],
        organizationsJson: ['org-1', 'org-2'],
      }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) return uacl
        return null
      })

      const acl = await service.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      expect(acl.isSuperAdmin).toBe(false)
      expect(acl.features.sort()).toEqual(['entities.records.view', 'example.*'])
      expect(acl.organizations).toEqual(['org-1', 'org-2'])
      expect(em.find).toHaveBeenCalledTimes(1)
    })

    it('preserves feature and organization correlation for scoped human-user role ACLs', async () => {
      const roleA: Partial<Role> = { id: 'role-a', name: 'admin' }
      const roleB: Partial<Role> = { id: 'role-b', name: 'employee' }
      const links: Array<Partial<UserRole>> = [
        { role: roleA as any },
        { role: roleB as any },
      ]
      const racls: Array<Partial<RoleAcl>> = [
        { role: roleA as any, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['entities.*'], organizationsJson: ['org-1'] },
        { role: roleB as any, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['example.todos.view'], organizationsJson: ['org-2'] },
      ]

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === UserRole && where?.user === baseUser.id) return links
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return racls
        return []
      })

      const acl = await service.loadAcl(baseUser.id!, { tenantId: null, organizationId: 'org-2' })
      expect(acl.isSuperAdmin).toBe(false)
      expect(acl.features).toEqual(['example.todos.view'])
      expect(acl.organizations && new Set(acl.organizations)).toEqual(new Set(['org-1', 'org-2']))
      await expect(service.userHasAllFeatures(
        baseUser.id!,
        ['entities.records.view'],
        { tenantId: null, organizationId: 'org-2' },
      )).resolves.toBe(false)

      const tenantAcl = await service.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      expect(tenantAcl.features.sort()).toEqual(['entities.*', 'example.todos.view'])
    })

    it('treats an empty role organization list as a deny-all scope for a human user (#4033)', async () => {
      const roleA: Partial<Role> = { id: 'role-a' }
      const links: Array<Partial<UserRole>> = [{ role: roleA as any }]
      const racls: Array<Partial<RoleAcl>> = [
        { role: roleA as any, tenantId: 'tenant-1', featuresJson: ['entities.records.view'], organizationsJson: [] },
      ]

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === UserRole && where?.user === baseUser.id) return links
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return racls
        return []
      })

      const acl = await service.loadAcl(baseUser.id!, { tenantId: null, organizationId: 'org-3' })
      // An empty organization allowlist is deny-all: it contributes zero organizations
      // and zero features so it cannot activate through another role's org visibility.
      expect(acl.organizations).toEqual([])
      expect(acl.features).toEqual([])
    })

    it('does not leak features from an empty-organization role into organizations granted by another role', async () => {
      const powerRole: Partial<Role> = { id: 'role-power' }
      const anchorRole: Partial<Role> = { id: 'role-anchor' }
      const spareRole: Partial<Role> = { id: 'role-spare' }
      const links: Array<Partial<UserRole>> = [
        { user: baseUser as User, role: powerRole as Role },
        { user: baseUser as User, role: anchorRole as Role },
        { user: baseUser as User, role: spareRole as Role },
      ]
      const racls: Array<Partial<RoleAcl>> = [
        { role: powerRole as Role, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['customers.companies.view'], organizationsJson: [] },
        { role: anchorRole as Role, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: [], organizationsJson: ['org-a'] },
        { role: spareRole as Role, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: [], organizationsJson: ['org-b'] },
      ]

      em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        if (entity === Organization && (where?.id === 'org-a' || where?.id === 'org-b')) {
          return { id: where.id, ancestorIds: [] }
        }
        return null
      })
      em.find.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User) return [baseUser]
        if (entity === UserRole) return links
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return racls
        return []
      })

      for (const organizationId of ['org-a', 'org-b', null] as const) {
        const acl = await service.loadAcl(baseUser.id!, { tenantId: 'tenant-1', organizationId })
        expect(acl.features).toEqual([])
        expect(acl.organizations).toEqual(['org-a', 'org-b'])

        const emAcl = await service.loadAclWithEntityManager(em as Parameters<RbacService['loadAclWithEntityManager']>[0], baseUser.id!, { tenantId: 'tenant-1', organizationId })
        expect(emAcl.features).toEqual([])
        expect(emAcl.organizations).toEqual(['org-a', 'org-b'])

        await expect(service.userHasAllFeatures(
          baseUser.id!,
          ['customers.companies.view'],
          { tenantId: 'tenant-1', organizationId },
        )).resolves.toBe(false)
      }

      const featureAccess = await service.resolveFeatureOrganizationAccess(
        baseUser.id!,
        ['customers.companies.view'],
        { tenantId: 'tenant-1' },
      )
      expect(featureAccess.unrestricted).toBe(false)
      expect(featureAccess.filterOrganizationIds([{ id: 'org-a' }, { id: 'org-b' }])).toEqual([])

      await expect(service.filterUsersByOrganizationFeatures(
        [baseUser.id!],
        { tenantId: 'tenant-1', organizationId: 'org-b' },
        ['customers.companies.view'],
      )).resolves.toEqual([])
    })

    it('marks isSuperAdmin when any role ACL has isSuperAdmin=true', async () => {
      const roleA: Partial<Role> = { id: 'role-a' }
      const links: Array<Partial<UserRole>> = [{ role: roleA as any }]
      const racls: Array<Partial<RoleAcl>> = [
        { role: roleA as any, tenantId: 'tenant-1', isSuperAdmin: true, featuresJson: [] },
      ]

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === UserRole && where?.user === baseUser.id) return links
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return racls
        return []
      })

      const acl = await service.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      expect(acl.isSuperAdmin).toBe(true)
    })

    it('keeps a role-level super-admin grant local to its organization', async () => {
      const roleA: Partial<Role> = { id: 'role-a' }
      const roleB: Partial<Role> = { id: 'role-b' }
      const links: Array<Partial<UserRole>> = [{ role: roleA as any }, { role: roleB as any }]
      const racls: Array<Partial<RoleAcl>> = [
        { role: roleA as any, tenantId: 'tenant-1', isSuperAdmin: true, featuresJson: [], organizationsJson: ['org-1'] },
        { role: roleB as any, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['documents.view'], organizationsJson: ['org-2'] },
      ]
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === UserRole && where?.user === baseUser.id) return links
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return racls
        return []
      })

      await expect(service.loadAcl(baseUser.id!, {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).resolves.toEqual({
        isSuperAdmin: false,
        features: ['*'],
        organizations: ['org-1', 'org-2'],
      })

      await expect(service.loadAcl(baseUser.id!, {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })).resolves.toEqual({
        isSuperAdmin: false,
        features: ['documents.view'],
        organizations: ['org-1', 'org-2'],
      })
    })

    it.each([
      ['null', null],
      ['__all__', ['__all__']],
    ])('keeps a %s organization role-level super-admin global in scoped projections', async (_label, organizationsJson) => {
      const restrictedRole: Partial<Role> = { id: 'role-restricted' }
      const unrestrictedRole: Partial<Role> = { id: 'role-unrestricted' }
      const links: Array<Partial<UserRole>> = [
        { role: restrictedRole as any },
        { role: unrestrictedRole as any },
      ]
      const racls: Array<Partial<RoleAcl>> = [
        {
          role: restrictedRole as any,
          tenantId: 'tenant-1',
          isSuperAdmin: true,
          featuresJson: [],
          organizationsJson: ['org-1'],
        },
        {
          role: unrestrictedRole as any,
          tenantId: 'tenant-1',
          isSuperAdmin: true,
          featuresJson: [],
          organizationsJson,
        },
      ]
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === UserAcl && where?.isSuperAdmin) return null
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any) => {
        if (entity === UserRole) return links
        if (entity === RoleAcl) return racls
        return []
      })

      await expect(service.loadAcl(baseUser.id!, {
        tenantId: 'tenant-2',
        organizationId: 'org-2',
      })).resolves.toEqual({
        isSuperAdmin: true,
        features: ['*'],
        organizations: null,
      })
    })

    it('does not treat an empty-organization super-admin role as global in scoped projections', async () => {
      const restrictedRole: Partial<Role> = { id: 'role-restricted' }
      const denyAllSuperRole: Partial<Role> = { id: 'role-empty-super' }
      const links: Array<Partial<UserRole>> = [
        { role: restrictedRole as Role },
        { role: denyAllSuperRole as Role },
      ]
      const racls: Array<Partial<RoleAcl>> = [
        {
          role: restrictedRole as Role,
          tenantId: 'tenant-1',
          isSuperAdmin: true,
          featuresJson: [],
          organizationsJson: ['org-1'],
        },
        {
          role: denyAllSuperRole as Role,
          tenantId: 'tenant-1',
          isSuperAdmin: true,
          featuresJson: [],
          organizationsJson: [],
        },
      ]
      em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === UserAcl && where?.isSuperAdmin) return null
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: unknown) => {
        if (entity === UserRole) return links
        if (entity === RoleAcl) return racls
        return []
      })

      await expect(service.loadAcl(baseUser.id!, {
        tenantId: 'tenant-2',
        organizationId: 'org-2',
      })).resolves.toEqual({
        isSuperAdmin: false,
        features: [],
        organizations: ['org-1'],
      })
    })

    it('keeps an organization-bound API key restricted when its role grants all organizations', async () => {
      const key: Partial<ApiKey> = {
        id: 'key-org-bound',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        rolesJson: ['role-a'],
        deletedAt: null,
      }
      const roleAcl: Partial<RoleAcl> = {
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        featuresJson: ['documents.manage'],
        organizationsJson: null,
      }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === ApiKey) return key
        return null
      })
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? [roleAcl] : [])

      const acl = await service.loadAcl('api_key:key-org-bound', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })

      expect(acl).toEqual({
        isSuperAdmin: false,
        features: ['documents.manage'],
        organizations: ['org-1'],
      })
    })

    it('ignores soft-deleted role ACLs for API keys', async () => {
      const key: Partial<ApiKey> = {
        id: 'key-revoked-role',
        tenantId: 'tenant-1',
        organizationId: null,
        rolesJson: ['role-a'],
        deletedAt: null,
      }
      const revokedRoleAcl: Partial<RoleAcl> = {
        role: { id: 'role-a' } as Role,
        tenantId: 'tenant-1',
        isSuperAdmin: true,
        featuresJson: ['documents.manage'],
        organizationsJson: null,
        deletedAt: new Date('2026-08-01T00:00:00Z'),
      }

      em.findOne.mockImplementation(async (entity: unknown) => entity === ApiKey ? key : null)
      em.find.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => (
        entity === RoleAcl && where.deletedAt !== null ? [revokedRoleAcl] : []
      ))

      await expect(service.loadAcl('api_key:key-revoked-role', {
        tenantId: 'tenant-1',
        organizationId: null,
      })).resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
    })

    it('preserves feature and organization correlation for tenant-scoped API-key roles', async () => {
      const key: Partial<ApiKey> = {
        id: 'key-disjoint-roles',
        tenantId: 'tenant-1',
        organizationId: null,
        rolesJson: ['role-documents', 'role-org-access'],
        deletedAt: null,
      }
      const roleAcls: Array<Partial<RoleAcl>> = [
        {
          role: { id: 'role-documents' } as Role,
          tenantId: 'tenant-1',
          isSuperAdmin: false,
          featuresJson: ['documents.view'],
          organizationsJson: ['org-1'],
        },
        {
          role: { id: 'role-org-access' } as Role,
          tenantId: 'tenant-1',
          isSuperAdmin: false,
          featuresJson: ['example.todos.view'],
          organizationsJson: ['org-2'],
        },
      ]

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === ApiKey) return key
        return null
      })
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? roleAcls : [])

      const scopedAcl = await service.loadAcl('api_key:key-disjoint-roles', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })
      expect(scopedAcl).toEqual({
        isSuperAdmin: false,
        features: ['example.todos.view'],
        organizations: ['org-1', 'org-2'],
      })
      await expect(service.userHasAllFeatures(
        'api_key:key-disjoint-roles',
        ['documents.view'],
        { tenantId: 'tenant-1', organizationId: 'org-2' },
      )).resolves.toBe(false)

      const tenantAcl = await service.loadAcl('api_key:key-disjoint-roles', {
        tenantId: 'tenant-1',
        organizationId: null,
      })
      expect(tenantAcl).toEqual({
        isSuperAdmin: false,
        features: ['documents.view', 'example.todos.view'],
        organizations: ['org-1', 'org-2'],
      })
    })

    it('applies a parent-scoped role to a selected descendant for human users', async () => {
      const role: Partial<Role> = { id: 'role-parent' }
      const links: Array<Partial<UserRole>> = [{ role: role as Role }]
      const roleAcl: Partial<RoleAcl> = {
        role: role as Role,
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        featuresJson: ['documents.view'],
        organizationsJson: ['org-parent'],
      }
      organizationHierarchyService.resolveAncestorIds.mockResolvedValue(['org-parent'])
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any) => {
        if (entity === UserRole) return links
        if (entity === RoleAcl) return [roleAcl]
        return []
      })

      const scope = { tenantId: 'tenant-1', organizationId: 'org-child' }
      await expect(service.loadAcl(baseUser.id!, scope)).resolves.toEqual({
        isSuperAdmin: false,
        features: ['documents.view'],
        organizations: ['org-parent', 'org-child'],
      })
      await expect(service.userHasAllFeatures(baseUser.id!, ['documents.view'], scope)).resolves.toBe(true)
    })

    it('applies a parent-scoped role to an API key bound to the descendant', async () => {
      const key: Partial<ApiKey> = {
        id: 'key-child',
        tenantId: 'tenant-1',
        organizationId: 'org-child',
        rolesJson: ['role-parent'],
        deletedAt: null,
      }
      const roleAcl: Partial<RoleAcl> = {
        role: { id: 'role-parent' } as Role,
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        featuresJson: ['documents.view'],
        organizationsJson: ['org-parent'],
      }
      organizationHierarchyService.resolveAncestorIds.mockResolvedValue(['org-parent'])
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === ApiKey) return key
        return null
      })
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? [roleAcl] : [])

      const scope = { tenantId: 'tenant-1', organizationId: 'org-child' }
      await expect(service.loadAcl('api_key:key-child', scope)).resolves.toEqual({
        isSuperAdmin: false,
        features: ['documents.view'],
        organizations: ['org-child'],
      })
      await expect(service.userHasAllFeatures('api_key:key-child', ['documents.view'], scope)).resolves.toBe(true)
    })

    it('fails closed for a restricted role when the selected organization does not exist', async () => {
      const role: Partial<Role> = { id: 'role-restricted' }
      organizationHierarchyService.resolveAncestorIds.mockResolvedValue(null)
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any) => {
        if (entity === UserRole) return [{ role }]
        if (entity === RoleAcl) {
          return [{ role, featuresJson: ['documents.view'], organizationsJson: ['org-missing'] }]
        }
        return []
      })

      const scope = { tenantId: 'tenant-1', organizationId: 'org-missing' }
      await expect(service.userHasAllFeatures(baseUser.id!, ['documents.view'], scope)).resolves.toBe(false)
    })

    it('treats an empty role organization list as deny-all for an API key', async () => {
      const key: Partial<ApiKey> = {
        id: 'key-empty-organizations',
        tenantId: 'tenant-1',
        organizationId: null,
        rolesJson: ['role-a', 'role-b'],
        deletedAt: null,
      }
      const denyAllRoleAcl: Partial<RoleAcl> = {
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        featuresJson: ['documents.view'],
        organizationsJson: [],
      }
      const orgRoleAcl: Partial<RoleAcl> = {
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        featuresJson: [],
        organizationsJson: ['org-2'],
      }
      em.findOne.mockImplementation(async (entity: any) => entity === ApiKey ? key : null)
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? [denyAllRoleAcl] : [])

      await expect(service.loadAcl('api_key:key-empty-organizations', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })).resolves.toEqual({
        isSuperAdmin: false,
        features: [],
        organizations: [],
      })

      const secondKey: Partial<ApiKey> = {
        ...key,
        id: 'key-empty-and-org',
      }
      em.findOne.mockImplementation(async (entity: any) => entity === ApiKey ? secondKey : null)
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? [denyAllRoleAcl, orgRoleAcl] : [])
      await expect(service.loadAcl('api_key:key-empty-and-org', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })).resolves.toEqual({
        isSuperAdmin: false,
        features: [],
        organizations: ['org-2'],
      })
    })

    it('applies role organization restrictions to a tenant-scoped API key', async () => {
      const key: Partial<ApiKey> = {
        id: 'key-tenant-bound',
        tenantId: 'tenant-1',
        organizationId: null,
        rolesJson: ['role-a'],
        deletedAt: null,
      }
      const roleAcl: Partial<RoleAcl> = {
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        featuresJson: ['documents.manage'],
        organizationsJson: ['org-1'],
      }

      em.findOne.mockImplementation(async (entity: any) => entity === ApiKey ? key : null)
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? [roleAcl] : [])

      const acl = await service.loadAcl('api_key:key-tenant-bound', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })

      expect(acl).toEqual({
        isSuperAdmin: false,
        features: [],
        organizations: ['org-1'],
      })
    })

    it('returns no organization access when key and role bounds do not overlap', async () => {
      const key: Partial<ApiKey> = {
        id: 'key-no-overlap',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        rolesJson: ['role-a'],
        deletedAt: null,
      }
      const roleAcl: Partial<RoleAcl> = {
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        featuresJson: ['documents.manage'],
        organizationsJson: ['org-2'],
      }

      em.findOne.mockImplementation(async (entity: any) => entity === ApiKey ? key : null)
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? [roleAcl] : [])

      const acl = await service.loadAcl('api_key:key-no-overlap', {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(acl).toEqual({
        isSuperAdmin: false,
        features: [],
        organizations: [],
      })
    })

    it('does not let an API-key super-admin role bypass its organization bound', async () => {
      const key: Partial<ApiKey> = {
        id: 'key-org-super',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        rolesJson: ['role-a'],
        deletedAt: null,
      }
      const roleAcl: Partial<RoleAcl> = {
        tenantId: 'tenant-1',
        isSuperAdmin: true,
        featuresJson: [],
        organizationsJson: null,
      }

      em.findOne.mockImplementation(async (entity: any) => entity === ApiKey ? key : null)
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? [roleAcl] : [])

      const acl = await service.loadAcl('api_key:key-org-super', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })

      expect(acl).toEqual({
        isSuperAdmin: false,
        features: ['*'],
        organizations: ['org-1'],
      })
    })
  })

  describe('getGrantedFeatures', () => {
    it('returns user grants after enabled-module filtering', async () => {
      jest
        .spyOn(enabledModulesRegistry, 'filterGrantsByEnabledModules')
        .mockImplementation((granted) => granted.filter((feature) => !feature.startsWith('search.')))

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) {
          return {
            isSuperAdmin: false,
            featuresJson: ['wms.view', 'search.global'],
            organizationsJson: null,
          }
        }
        return null
      })

      const granted = await service.getGrantedFeatures(baseUser.id!, { tenantId: null, organizationId: null })
      expect(enabledModulesRegistry.filterGrantsByEnabledModules).toHaveBeenCalledWith(['wms.view', 'search.global'])
      expect(granted).toEqual(['wms.view'])
    })

    it('returns the union of role-aggregated grants after enabled-module filtering', async () => {
      const roleA: Partial<Role> = { id: 'role-a' }
      const roleB: Partial<Role> = { id: 'role-b' }
      const links: Array<Partial<UserRole>> = [{ role: roleA as any }, { role: roleB as any }]
      const racls: Array<Partial<RoleAcl>> = [
        { role: roleA as any, tenantId: 'tenant-1', featuresJson: ['entities.*'], organizationsJson: null },
        { role: roleB as any, tenantId: 'tenant-1', featuresJson: ['example.todos.view'], organizationsJson: null },
      ]
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === UserRole && where?.user === baseUser.id) return links
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return racls
        return []
      })

      const grants = await service.getGrantedFeatures(baseUser.id!, { tenantId: null, organizationId: null })
      expect(grants.sort()).toEqual(['entities.*', 'example.todos.view'])
    })

    it('passes ["*"] through filterGrantsByEnabledModules for super admin users', async () => {
      jest
        .spyOn(enabledModulesRegistry, 'filterGrantsByEnabledModules')
        .mockReturnValue(['auth.*', 'wms.*'])

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) {
          return { isSuperAdmin: true, featuresJson: [] }
        }
        return null
      })

      const granted = await service.getGrantedFeatures(baseUser.id!, { tenantId: null, organizationId: null })
      expect(enabledModulesRegistry.filterGrantsByEnabledModules).toHaveBeenCalledWith(['*'])
      expect(granted).toEqual(['auth.*', 'wms.*'])
    })

    it('returns [] when the requested organization is outside the user restricted list', async () => {
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) {
          return {
            isSuperAdmin: false,
            featuresJson: ['wms.view'],
            organizationsJson: ['org-1'],
          }
        }
        return null
      })

      const granted = await service.getGrantedFeatures(baseUser.id!, { tenantId: null, organizationId: 'org-2' })
      expect(granted).toEqual([])
    })

    it('returns [] for unknown users', async () => {
      em.findOne.mockImplementation(async () => null)
      const granted = await service.getGrantedFeatures('missing', { tenantId: null, organizationId: null })
      expect(granted).toEqual([])
    })

    it('returns filtered features for api_key users via role ACL aggregation', async () => {
      jest
        .spyOn(enabledModulesRegistry, 'filterGrantsByEnabledModules')
        .mockImplementation((grants) => grants.filter((f) => !f.startsWith('search.')))

      const apiKeyId = 'key-abc'
      const apiKey: Partial<ApiKey> = {
        id: apiKeyId,
        tenantId: 'tenant-1',
        organizationId: null,
        rolesJson: ['role-x'],
        expiresAt: null,
        deletedAt: null,
      }
      const racl: Partial<RoleAcl> = {
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        featuresJson: ['wms.view', 'search.global'],
        organizationsJson: null,
      }

      em.findOne.mockImplementation(async (entity: any) => {
        if (entity === ApiKey) return apiKey
        return null
      })
      em.find.mockImplementation(async (entity: any) => {
        if (entity === RoleAcl) return [racl]
        return []
      })

      const granted = await service.getGrantedFeatures(`api_key:${apiKeyId}`, { tenantId: null, organizationId: null })
      expect(granted).toEqual(['wms.view'])
    })
  })

  describe('tenantHasFeature', () => {
    it('returns false without a tenant id', async () => {
      const ok = await service.tenantHasFeature(null, 'data_sync.run')

      expect(ok).toBe(false)
      expect(em.find).not.toHaveBeenCalled()
    })

    it('matches role ACL grants with wildcard semantics for scheduler feature checks', async () => {
      const roleAcls: Array<Partial<RoleAcl>> = [
        { tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['data_sync.*'], organizationsJson: null },
      ]

      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return roleAcls
        return []
      })

      const ok = await service.tenantHasFeature('tenant-1', 'data_sync.run', { organizationId: 'org-1' })

      expect(ok).toBe(true)
      expect(em.find).toHaveBeenCalledWith(RoleAcl, { tenantId: 'tenant-1', deletedAt: null }, {})
    })

    it('returns true when an in-scope role ACL is marked super admin', async () => {
      const roleAcls: Array<Partial<RoleAcl>> = [
        { tenantId: 'tenant-1', isSuperAdmin: true, featuresJson: [], organizationsJson: ['org-1'] },
      ]

      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return roleAcls
        return []
      })
      const ok = await service.tenantHasFeature('tenant-1', 'data_sync.run', { organizationId: 'org-1' })

      expect(ok).toBe(true)
    })

    it('honors parent organization grants for a selected descendant', async () => {
      const roleAcls: Array<Partial<RoleAcl>> = [
        { tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['data_sync.*'], organizationsJson: ['org-parent'] },
      ]
      organizationHierarchyService.resolveAncestorIds.mockResolvedValue(['org-parent'])
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? roleAcls : [])

      await expect(service.tenantHasFeature(
        'tenant-1',
        'data_sync.run',
        { organizationId: 'org-child' },
      )).resolves.toBe(true)
    })

    it('denies a nulled tenant feature before wildcard and super-admin grants', async () => {
      applyAclFeatureOverrides({ 'data_sync.run': null })
      const roleAcls: Array<Partial<RoleAcl>> = [
        { tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['data_sync.*'], organizationsJson: null },
        { tenantId: 'tenant-1', isSuperAdmin: true, featuresJson: [], organizationsJson: null },
      ]
      em.find.mockResolvedValue(roleAcls)

      await expect(service.tenantHasFeature('tenant-1', 'data_sync.run')).resolves.toBe(false)
    })

    it('honors organization restrictions on role ACLs', async () => {
      const roleAcls: Array<Partial<RoleAcl>> = [
        { tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['data_sync.*'], organizationsJson: ['org-1'] },
      ]

      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return roleAcls
        return []
      })

      const ok = await service.tenantHasFeature('tenant-1', 'data_sync.run', { organizationId: 'org-2' })

      expect(ok).toBe(false)
    })

    it('drops grants from disabled modules before evaluating tenant features', async () => {
      jest
        .spyOn(enabledModulesRegistry, 'filterGrantsByEnabledModules')
        .mockImplementation((granted) => granted.filter((feature) => !feature.startsWith('data_sync.')))

      const roleAcls: Array<Partial<RoleAcl>> = [
        { tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['data_sync.*'], organizationsJson: null },
      ]

      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return roleAcls
        return []
      })

      const ok = await service.tenantHasFeature('tenant-1', 'data_sync.run')

      expect(ok).toBe(false)
      expect(enabledModulesRegistry.filterGrantsByEnabledModules).toHaveBeenCalledWith(['data_sync.*'])
    })
  })

  describe('userHasAllFeatures', () => {
    it.each([
      { acl: { isSuperAdmin: false, features: ['example.manage'], organizations: null } },
      { acl: { isSuperAdmin: false, features: ['example.*'], organizations: null } },
      { acl: { isSuperAdmin: true, features: [], organizations: null } },
    ])('denies a removed feature for explicit, wildcard, and superadmin staff subjects', async ({ acl }) => {
      applyAclFeatureOverrides({ 'example.manage': null })
      jest.spyOn(service, 'loadAcl').mockResolvedValue(acl)

      await expect(service.userHasAllFeatures(
        baseUser.id!,
        ['example.manage'],
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )).resolves.toBe(false)
    })

    it('keeps an unaffected sibling staff feature authorized', async () => {
      applyAclFeatureOverrides({ 'example.manage': null })
      jest.spyOn(service, 'loadAcl').mockResolvedValue({
        isSuperAdmin: false,
        features: ['example.*'],
        organizations: null,
      })

      await expect(service.userHasAllFeatures(
        baseUser.id!,
        ['example.view'],
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )).resolves.toBe(true)
    })

    it('returns true when no required features', async () => {
      const ok = await service.userHasAllFeatures('any', [], { tenantId: null, organizationId: null })
      expect(ok).toBe(true)
    })

    it('returns true for super admin user', async () => {
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) {
          const uacl: Partial<UserAcl> = { isSuperAdmin: true, featuresJson: [] }
          return uacl
        }
        return null
      })

      const ok = await service.userHasAllFeatures(baseUser.id!, ['anything.here'], { tenantId: null, organizationId: null })
      expect(ok).toBe(true)
    })

    it('returns false for super admin when the required feature belongs to a disabled module', async () => {
      jest.spyOn(enabledModulesRegistry, 'hasEnabledModulesRegistry').mockReturnValue(true)
      jest.spyOn(enabledModulesRegistry, 'getEnabledModuleIds').mockReturnValue(['auth'])

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) {
          const uacl: Partial<UserAcl> = { isSuperAdmin: true, featuresJson: [] }
          return uacl
        }
        return null
      })

      const ok = await service.userHasAllFeatures(baseUser.id!, ['search.global'], { tenantId: null, organizationId: null })
      expect(ok).toBe(false)
    })

    it('keeps elevated features within the direct ACL organization and enabled modules', async () => {
      jest.spyOn(enabledModulesRegistry, 'hasEnabledModulesRegistry').mockReturnValue(true)
      jest.spyOn(enabledModulesRegistry, 'getEnabledModuleIds').mockReturnValue(['auth'])

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) {
          const uacl: Partial<UserAcl> = {
            isSuperAdmin: true,
            featuresJson: [],
            organizationsJson: ['org-2'],
          }
          return uacl
        }
        return null
      })

      await expect(service.userHasAllFeatures(
        baseUser.id!, ['auth.users.list'], { tenantId: null, organizationId: 'org-1' },
      )).resolves.toBe(false)
      await expect(service.userHasAllFeatures(
        baseUser.id!, ['auth.users.list'], { tenantId: null, organizationId: 'org-2' },
      )).resolves.toBe(true)
      await expect(service.userHasAllFeatures(
        baseUser.id!, ['search.global'], { tenantId: null, organizationId: 'org-2' },
      )).resolves.toBe(false)
      await expect(service.loadAcl(baseUser.id!, {
        tenantId: 'tenant-1', organizationId: 'org-2',
      })).resolves.toEqual({ isSuperAdmin: false, features: ['*'], organizations: ['org-2'] })
      const access = await service.resolveFeatureOrganizationAccess(
        baseUser.id!, ['auth.users.list'], { tenantId: 'tenant-1' },
      )
      expect(access.unrestricted).toBe(false)
      expect(access.filterOrganizationIds([{ id: 'org-1' }, { id: 'org-2' }])).toEqual(['org-2'])
    })

    it('checks wildcard "*" grants all', async () => {
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) {
          const uacl: Partial<UserAcl> = { isSuperAdmin: false, featuresJson: ['*'] }
          return uacl
        }
        return null
      })

      const ok = await service.userHasAllFeatures(baseUser.id!, ['entities.definitions.manage', 'other.feature'], { tenantId: null, organizationId: null })
      expect(ok).toBe(true)
    })

    it('checks prefix wildcard like "entities.*"', async () => {
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) {
          const uacl: Partial<UserAcl> = { isSuperAdmin: false, featuresJson: ['entities.*'] }
          return uacl
        }
        return null
      })

      const ok1 = await service.userHasAllFeatures(baseUser.id!, ['entities.records.view'], { tenantId: null, organizationId: null })
      const ok2 = await service.userHasAllFeatures(baseUser.id!, ['entities'], { tenantId: null, organizationId: null })
      const ok3 = await service.userHasAllFeatures(baseUser.id!, ['auth.users.list'], { tenantId: null, organizationId: null })
      expect(ok1).toBe(true)
      expect(ok2).toBe(true)
      expect(ok3).toBe(false)
    })

    it('returns false when organization not included in restricted list', async () => {
      const roleA: Partial<Role> = { id: 'role-a' }
      const links: Array<Partial<UserRole>> = [{ role: roleA as any }]
      const racls: Array<Partial<RoleAcl>> = [
        { role: roleA as any, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['entities.records.view'], organizationsJson: ['org-1'] },
      ]
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === UserRole && where?.user === baseUser.id) return links
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return racls
        return []
      })

      const ok = await service.userHasAllFeatures(baseUser.id!, ['entities.records.view'], { tenantId: null, organizationId: 'org-2' })
      expect(ok).toBe(false)
    })

    it('drops grants from disabled modules before evaluating non-superadmin permissions', async () => {
      jest
        .spyOn(enabledModulesRegistry, 'filterGrantsByEnabledModules')
        .mockImplementation((granted) => granted.filter((feature) => !feature.startsWith('search.')))

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) {
          const uacl: Partial<UserAcl> = {
            isSuperAdmin: false,
            featuresJson: ['auth.*', 'search.global'],
            organizationsJson: null,
          }
          return uacl
        }
        return null
      })

      const canUseAuth = await service.userHasAllFeatures(baseUser.id!, ['auth.users.list'], { tenantId: null, organizationId: null })
      const canUseSearch = await service.userHasAllFeatures(baseUser.id!, ['search.global'], { tenantId: null, organizationId: null })

      expect(canUseAuth).toBe(true)
      expect(canUseSearch).toBe(false)
      expect(enabledModulesRegistry.filterGrantsByEnabledModules).toHaveBeenCalledWith(['auth.*', 'search.global'])
    })

    it('ignores organization restriction when any role grants all-org visibility (organizations=null)', async () => {
      const roleA: Partial<Role> = { id: 'role-a' }
      const links: Array<Partial<UserRole>> = [{ role: roleA as any }]
      const racls: Array<Partial<RoleAcl>> = [
        { role: roleA as any, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['entities.records.view'], organizationsJson: null },
      ]
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === UserRole && where?.user === baseUser.id) return links
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return racls
        return []
      })

      const ok = await service.userHasAllFeatures(baseUser.id!, ['entities.records.view'], { tenantId: null, organizationId: 'org-unknown' })
      expect(ok).toBe(true)
    })
  })

  describe('explicitly empty organization visibility without an organization context', () => {
    const noOrganization = { tenantId: 'tenant-1', organizationId: null }

    function mockUserAcl(organizationsJson: string[] | null, isSuperAdmin = false) {
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id) {
          const uacl: Partial<UserAcl> = { isSuperAdmin, featuresJson: ['entities.*'], organizationsJson }
          return uacl
        }
        return null
      })
    }

    it('denies a user ACL whose organization list is empty', async () => {
      const resolveEffective = jest.spyOn(featurePolicy, 'resolveEffectiveFeatures').mockReturnValue(['entities.definitions.manage'])
      mockUserAcl([])

      await expect(service.userHasAllFeatures(baseUser.id!, ['entities.definitions.manage'], noOrganization))
        .resolves.toBe(false)
      await expect(service.userHasAllFeaturesWithEntityManager(em as any, baseUser.id!, ['entities.definitions.manage'], noOrganization))
        .resolves.toBe(false)
      await expect(service.getEffectiveFeatures(baseUser.id!, noOrganization)).resolves.toEqual([])
      await expect(service.getGrantedFeatures(baseUser.id!, noOrganization)).resolves.toEqual([])
      await expect(service.getGrantedFeaturesWithEntityManager(em as any, baseUser.id!, noOrganization)).resolves.toEqual([])
      expect(resolveEffective).not.toHaveBeenCalled()
    })

    it('denies a user whose only role has an empty organization list', async () => {
      const roleA: Partial<Role> = { id: 'role-a' }
      const links: Array<Partial<UserRole>> = [{ role: roleA as any }]
      const racls: Array<Partial<RoleAcl>> = [
        { role: roleA as any, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['entities.*'], organizationsJson: [] },
      ]
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        return null
      })
      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === UserRole && where?.user === baseUser.id) return links
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return racls
        return []
      })

      await expect(service.userHasAllFeatures(baseUser.id!, ['entities.definitions.manage'], noOrganization))
        .resolves.toBe(false)
      await expect(service.userHasAllFeaturesWithEntityManager(em as any, baseUser.id!, ['entities.definitions.manage'], noOrganization))
        .resolves.toBe(false)
      await expect(service.getGrantedFeaturesWithEntityManager(em as any, baseUser.id!, noOrganization)).resolves.toEqual([])
    })

    it('denies an API key bound to an organization its roles do not cover', async () => {
      const apiKeyPrincipal = 'api_key:key-uncovered-organization'
      em.findOne.mockImplementation(async (entity: any) => entity === ApiKey ? {
        id: 'key-uncovered-organization',
        tenantId: 'tenant-1',
        organizationId: 'org-key',
        rolesJson: ['role-a'],
        deletedAt: null,
      } : null)
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? [{
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        featuresJson: ['entities.*'],
        organizationsJson: ['org-other'],
      }] : [])

      await expect(service.loadAcl(apiKeyPrincipal, noOrganization)).resolves.toEqual({
        isSuperAdmin: false,
        features: [],
        organizations: [],
      })
      await expect(service.userHasAllFeatures(apiKeyPrincipal, ['entities.definitions.manage'], noOrganization))
        .resolves.toBe(false)
      await expect(service.userHasAllFeaturesWithEntityManager(em as any, apiKeyPrincipal, ['entities.definitions.manage'], noOrganization))
        .resolves.toBe(false)
      await expect(service.getEffectiveFeatures(apiKeyPrincipal, noOrganization)).resolves.toEqual([])
      await expect(service.getGrantedFeatures(apiKeyPrincipal, noOrganization)).resolves.toEqual([])
      await expect(service.getGrantedFeaturesWithEntityManager(em as any, apiKeyPrincipal, noOrganization)).resolves.toEqual([])
    })

    it.each<[string, string[] | null]>([
      ['unrestricted (null)', null],
      ['all organizations', ['__all__']],
      ['a non-empty list', ['org-1']],
    ])('keeps granting a user ACL with %s visibility', async (_label, organizationsJson) => {
      jest.spyOn(featurePolicy, 'resolveEffectiveFeatures').mockReturnValue(['entities.definitions.manage'])
      mockUserAcl(organizationsJson)

      await expect(service.userHasAllFeatures(baseUser.id!, ['entities.definitions.manage'], noOrganization))
        .resolves.toBe(true)
      await expect(service.getGrantedFeatures(baseUser.id!, noOrganization)).resolves.toEqual(['entities.*'])
      await expect(service.getEffectiveFeatures(baseUser.id!, noOrganization)).resolves.toEqual(['entities.definitions.manage'])
    })

    it('does not grant platform access from a super-admin user ACL with an empty organization list', async () => {
      mockUserAcl([], true)

      await expect(service.userHasAllFeatures(baseUser.id!, ['entities.definitions.manage'], noOrganization))
        .resolves.toBe(false)
    })
  })

  describe('resolveFeatureOrganizationAccess', () => {
    const organizations = [
      { id: 'org-1', ancestorIds: [] },
      { id: 'org-2', ancestorIds: [] },
    ]

    it('keeps only organizations where the required feature is granted', async () => {
      const unrestrictedRole: Partial<Role> = { id: 'role-unrestricted' }
      const riskRole: Partial<Role> = { id: 'role-risk' }
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any) => {
        if (entity === UserRole) return [
          { role: unrestrictedRole },
          { role: riskRole },
        ]
        if (entity === RoleAcl) return [
          {
            role: unrestrictedRole,
            featuresJson: ['eudr.statements.view'],
            organizationsJson: null,
          },
          {
            role: riskRole,
            featuresJson: ['eudr.risk.view'],
            organizationsJson: ['org-1'],
          },
        ]
        return []
      })

      const access = await service.resolveFeatureOrganizationAccess(
        baseUser.id!,
        ['eudr.risk.view'],
        { tenantId: 'tenant-1' },
      )
      expect(access.unrestricted).toBe(false)
      expect(access.filterOrganizationIds(organizations)).toEqual(['org-1'])
    })

    it('keeps tenant-level progress jobs owner-only with unrestricted view and scoped management', async () => {
      const viewRole = { id: 'role-progress-view' }
      const manageRole = { id: 'role-progress-manage' }
      em.findOne.mockImplementation(async (entity: unknown) => entity === User ? baseUser : null)
      em.find.mockImplementation(async (entity: unknown) => {
        if (entity === UserRole) return [{ role: viewRole }, { role: manageRole }]
        if (entity === RoleAcl) return [
          { role: viewRole, featuresJson: ['progress.view'], organizationsJson: null },
          { role: manageRole, featuresJson: ['progress.manage'], organizationsJson: ['org-1'] },
        ]
        if (entity === Organization) return organizations
        return []
      })
      const container = createContainer().register({ em: asValue(em), rbacService: asValue(service) })
      const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: null, roles: [] }
      const access = jest.spyOn(service, 'resolveFeatureOrganizationAccess')

      await expect(service.resolveFeatureOrganizationAccess(auth.sub, ['progress.view'], {
        tenantId: auth.tenantId,
      })).resolves.toMatchObject({ unrestricted: true })
      await expect(resolveProgressListViewer(container, auth, auth.tenantId, null)).resolves.toEqual({
        userId: 'user-1',
        managedOrganizationIds: ['org-1'],
        canManageWithoutOrganization: false,
      })

      access.mockClear()
      await expect(resolveProgressListViewer(container, auth, auth.tenantId, ['org-1', 'org-2'])).resolves.toEqual({
        userId: 'user-1',
        managedOrganizationIds: ['org-1'],
        canManageWithoutOrganization: false,
      })
      expect(access).toHaveBeenCalledTimes(1)
      expect(access).toHaveBeenCalledWith(auth.sub, ['progress.manage'], { tenantId: auth.tenantId })
    })

    it('preserves unrestricted access when every required feature is globally granted', async () => {
      const role: Partial<Role> = { id: 'role-global' }
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any) => {
        if (entity === UserRole) return [{ role }]
        if (entity === RoleAcl) return [{
          role,
          featuresJson: ['eudr.risk.view'],
          organizationsJson: null,
        }]
        return []
      })

      const access = await service.resolveFeatureOrganizationAccess(
        baseUser.id!,
        ['eudr.risk.view'],
        { tenantId: 'tenant-1' },
      )
      expect(access.unrestricted).toBe(true)
      expect(access.filterOrganizationIds(organizations)).toEqual(['org-1', 'org-2'])
    })

    it('honors parent organization grants for descendant candidates', async () => {
      const role: Partial<Role> = { id: 'role-parent' }
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any) => {
        if (entity === UserRole) return [{ role }]
        if (entity === RoleAcl) return [{
          role,
          featuresJson: ['eudr.risk.view'],
          organizationsJson: ['org-parent'],
        }]
        return []
      })

      const access = await service.resolveFeatureOrganizationAccess(
        baseUser.id!,
        ['eudr.risk.view'],
        {
          tenantId: 'tenant-1',
        },
      )
      expect(access.unrestricted).toBe(false)
      expect(access.filterOrganizationIds([
        { id: 'org-parent', ancestorIds: [] },
        { id: 'org-child', ancestorIds: ['org-parent'] },
        { id: 'org-sibling', ancestorIds: [] },
      ])).toEqual(['org-parent', 'org-child'])
    })

    it('requires every feature to be granted in the same organization', async () => {
      const roleA: Partial<Role> = { id: 'role-a' }
      const roleB: Partial<Role> = { id: 'role-b' }
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any) => {
        if (entity === UserRole) return [{ role: roleA }, { role: roleB }]
        if (entity === RoleAcl) return [
          { role: roleA, featuresJson: ['feature.read'], organizationsJson: ['org-1'] },
          { role: roleB, featuresJson: ['feature.export'], organizationsJson: ['org-2'] },
        ]
        return []
      })

      const access = await service.resolveFeatureOrganizationAccess(
        baseUser.id!,
        ['feature.read', 'feature.export'],
        { tenantId: 'tenant-1' },
      )

      expect(access.unrestricted).toBe(false)
      expect(access.filterOrganizationIds(organizations)).toEqual([])
    })

    it('keeps a per-user ACL exclusive and organization-scoped', async () => {
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return {
          isSuperAdmin: false,
          featuresJson: ['eudr.risk.view'],
          organizationsJson: ['org-1'],
        }
        return null
      })

      const access = await service.resolveFeatureOrganizationAccess(
        baseUser.id!,
        ['eudr.risk.view'],
        { tenantId: 'tenant-1' },
      )

      expect(access.unrestricted).toBe(false)
      expect(access.filterOrganizationIds(organizations)).toEqual(['org-1'])
      expect(em.find).toHaveBeenCalledWith(
        UserRole,
        { user: baseUser.id, deletedAt: null, role: { tenantId: baseUser.tenantId, deletedAt: null } },
        { populate: ['role'] },
      )
      expect(em.find.mock.calls.filter(([entity]) => entity === UserRole)).toHaveLength(1)
    })

    it('treats an empty-organization super-admin role as deny-all', async () => {
      const role: Partial<Role> = { id: 'role-super' }
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any) => {
        if (entity === UserRole) return [{ role }]
        if (entity === RoleAcl) return [{
          role,
          isSuperAdmin: true,
          featuresJson: [],
          organizationsJson: [],
        }]
        return []
      })

      const access = await service.resolveFeatureOrganizationAccess(
        baseUser.id!,
        ['eudr.risk.view'],
        { tenantId: 'tenant-1' },
      )

      expect(access.unrestricted).toBe(false)
      expect(access.filterOrganizationIds(organizations)).toEqual([])
      await expect(service.loadAcl(baseUser.id!, { tenantId: 'tenant-1', organizationId: 'org-1' })).resolves.toEqual({
        isSuperAdmin: false,
        features: [],
        organizations: [],
      })
    })

    it('preserves the existing cross-tenant global super-admin shortcut', async () => {
      const globalSuperAcl = {
        isSuperAdmin: true,
        featuresJson: [],
        organizationsJson: null,
      }
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.isSuperAdmin === true
          && where?.tenantId === baseUser.tenantId && where?.deletedAt === null) return globalSuperAcl
        return null
      })

      const access = await service.resolveFeatureOrganizationAccess(
        baseUser.id!,
        ['eudr.risk.view'],
        { tenantId: 'another-tenant' },
      )

      expect(access.unrestricted).toBe(true)
      expect(access.filterOrganizationIds(organizations)).toEqual(['org-1', 'org-2'])
    })

    it('keeps an organization-bound API key inside its exact key scope', async () => {
      const key: Partial<ApiKey> = {
        id: 'key-org-bound',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        rolesJson: ['role-global'],
        deletedAt: null,
      }
      em.findOne.mockImplementation(async (entity: any) => entity === ApiKey ? key : null)
      em.find.mockImplementation(async (entity: any) => entity === RoleAcl ? [{
        featuresJson: ['eudr.risk.view'],
        organizationsJson: null,
      }] : [])

      const access = await service.resolveFeatureOrganizationAccess(
        'api_key:key-org-bound',
        ['eudr.risk.view'],
        { tenantId: 'tenant-1' },
      )

      expect(access.unrestricted).toBe(false)
      expect(access.filterOrganizationIds([
        { id: 'org-1', ancestorIds: [] },
        { id: 'org-1-child', ancestorIds: ['org-1'] },
      ])).toEqual(['org-1'])
    })

    describe('grant snapshot cache', () => {
      let restrictedOrganizations: string[]

      beforeEach(() => {
        restrictedOrganizations = ['org-1']
        const role: Partial<Role> = { id: 'role-cached' }
        em.findOne.mockImplementation(async (entity: unknown, where: { id?: string } | undefined) => {
          if (entity === User && where?.id === baseUser.id) return baseUser
          return null
        })
        em.find.mockImplementation(async (entity: unknown) => {
          if (entity === UserRole) return [{ role }]
          if (entity === RoleAcl) return [{
            role,
            featuresJson: ['eudr.risk.view'],
            organizationsJson: restrictedOrganizations,
          }]
          return []
        })
      })

      it('reuses the cached grants across required feature sets without querying again', async () => {
        const first = await service.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view'],
          { tenantId: 'tenant-1' },
        )
        const findCalls = em.find.mock.calls.length
        const findOneCalls = em.findOne.mock.calls.length

        const second = await service.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view', 'eudr.statements.view'],
          { tenantId: 'tenant-1' },
        )

        expect(em.find.mock.calls.length).toBe(findCalls)
        expect(em.findOne.mock.calls.length).toBe(findOneCalls)
        expect(first.filterOrganizationIds(organizations)).toEqual(['org-1'])
        expect(second.filterOrganizationIds(organizations)).toEqual([])
      })

      it('drops the cached grants when the user cache is invalidated', async () => {
        const before = await service.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view'],
          { tenantId: 'tenant-1' },
        )
        expect(before.filterOrganizationIds(organizations)).toEqual(['org-1'])

        restrictedOrganizations = ['org-2']
        await service.invalidateUserCache(baseUser.id!)

        const after = await service.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view'],
          { tenantId: 'tenant-1' },
        )
        expect(after.filterOrganizationIds(organizations)).toEqual(['org-2'])
      })

      it('drops the cached grants when the tenant cache is invalidated', async () => {
        const before = await service.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view'],
          { tenantId: 'tenant-1' },
        )
        expect(before.filterOrganizationIds(organizations)).toEqual(['org-1'])

        restrictedOrganizations = ['org-2']
        await service.invalidateTenantCache('tenant-1')

        const after = await service.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view'],
          { tenantId: 'tenant-1' },
        )
        expect(after.filterOrganizationIds(organizations)).toEqual(['org-2'])
      })

      it('ignores a malformed cached grant snapshot', async () => {
        await cache.set(`rbac:feature-organizations:scoped-admin-v3:${baseUser.id}:tenant-1`, { kind: 'roles', roleGrants: 'invalid' })

        const access = await service.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view'],
          { tenantId: 'tenant-1' },
        )

        expect(access.filterOrganizationIds(organizations)).toEqual(['org-1'])
      })

      it('reuses the shared cache across fresh request-scoped RbacService instances with zero DB queries (#13872)', async () => {
        const first = await service.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view'],
          { tenantId: 'tenant-1' },
        )
        expect(first.filterOrganizationIds(organizations)).toEqual(['org-1'])

        const freshService = new RbacService(em as unknown as EntityManager, cache)
        const findCallsBefore = em.find.mock.calls.length
        const findOneCallsBefore = em.findOne.mock.calls.length

        const second = await freshService.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view'],
          { tenantId: 'tenant-1' },
        )

        expect(em.find.mock.calls.length).toBe(findCallsBefore)
        expect(em.findOne.mock.calls.length).toBe(findOneCallsBefore)
        expect(second.filterOrganizationIds(organizations)).toEqual(['org-1'])
      })

      it('evicts cached cross-tenant global super-admin grants when the home tenant cache is invalidated (#13872)', async () => {
        let superAdminActive = true
        const superRole: Partial<Role> = { id: 'role-global-super' }
        em.findOne.mockImplementation(async (entity: unknown, where: { id?: string } | undefined) => {
          if (entity === User && where?.id === baseUser.id) return baseUser
          return null
        })
        em.find.mockImplementation(async (entity: unknown) => {
          if (entity === UserRole) return [{ role: superRole }]
          if (entity === RoleAcl) {
            return superAdminActive
              ? [{ role: superRole, isSuperAdmin: true, featuresJson: ['*'], organizationsJson: null }]
              : []
          }
          return []
        })

        const before = await service.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view'],
          { tenantId: 'tenant-foreign' },
        )
        expect(before.unrestricted).toBe(true)

        superAdminActive = false
        await service.invalidateTenantCache(baseUser.tenantId!)

        const freshService = new RbacService(em as unknown as EntityManager, cache)
        const after = await freshService.resolveFeatureOrganizationAccess(
          baseUser.id!,
          ['eudr.risk.view'],
          { tenantId: 'tenant-foreign' },
        )
        expect(after.unrestricted).toBe(false)
        expect(after.filterOrganizationIds(organizations)).toEqual([])
      })
    })
  })

  describe('Cache behavior', () => {
    it('should cache ACL results and not query database on second call', async () => {
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id && where?.tenantId === baseUser.tenantId) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      const acl1 = await service.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      const acl2 = await service.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })

      expect(acl1).toEqual(acl2)
      expect(em.findOne).toHaveBeenCalledTimes(callsForScopes(1)) // First load triggers global + user + ACL lookups
    })

    it('invalidates scoped ACL projections with the Directory tenant scope tag', async () => {
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['documents.view'], organizationsJson: null }
        }
        return null
      })
      const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

      await service.loadAcl(baseUser.id!, scope)
      await service.loadAcl(baseUser.id!, scope)
      expect(em.findOne).toHaveBeenCalledTimes(3)

      await cache.deleteByTags!([buildOrgScopeTenantCacheTag('tenant-1')])
      await service.loadAcl(baseUser.id!, scope)

      expect(em.findOne).toHaveBeenCalledTimes(5)
    })

    it('should cache separately for different scopes (different tenants)', async () => {
      const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }
      
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user.id) return user
        if (entity === UserAcl && where?.tenantId === 'tenant-1') {
          return { isSuperAdmin: false, featuresJson: ['tenant1.feature'], organizationsJson: null }
        }
        if (entity === UserAcl && where?.tenantId === 'tenant-2') {
          return { isSuperAdmin: false, featuresJson: ['tenant2.feature'], organizationsJson: null }
        }
        return null
      })

      const acl1 = await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: null })
      const acl2 = await service.loadAcl(user.id, { tenantId: 'tenant-2', organizationId: null })
      
      expect(acl1.features).toEqual(['tenant1.feature'])
      expect(acl2.features).toEqual(['tenant2.feature'])
      expect(em.findOne).toHaveBeenCalledTimes(callsForScopes(2)) // 3 queries on first scope, then 2 on next
    })

    it('should cache separately for different scopes (different organizations)', async () => {
      const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }
      
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user.id) return user
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      const acl1 = await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      const acl2 = await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-2' })
      
      expect(acl1).toEqual(acl2) // Same data
      expect(em.findOne).toHaveBeenCalledTimes(callsForScopes(2))
    })

    it('should maintain cache isolation between different users', async () => {
      const user1 = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }
      const user2 = { id: 'user-2', tenantId: 'tenant-1', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user1.id) return user1
        if (entity === User && where?.id === user2.id) return user2
        if (entity === UserAcl && where?.user === user1.id) {
          return { isSuperAdmin: false, featuresJson: ['user1.feature'], organizationsJson: null }
        }
        if (entity === UserAcl && where?.user === user2.id) {
          return { isSuperAdmin: true, featuresJson: ['user2.feature'], organizationsJson: null }
        }
        return null
      })

      const acl1 = await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: null })
      const acl2 = await service.loadAcl(user2.id, { tenantId: 'tenant-1', organizationId: null })
      
      expect(acl1.isSuperAdmin).toBe(false)
      expect(acl1.features).toEqual(['user1.feature'])
      expect(acl2.isSuperAdmin).toBe(true)
      expect(acl2.features).toEqual(['*'])
    })

    it('should invalidate cache for specific user', async () => {
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await service.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      await service.invalidateUserCache(baseUser.id!)
      await service.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })

      expect(em.findOne).toHaveBeenCalledTimes(6) // Two loads of same scope -> 3 queries each
    })

    it('should invalidate all scopes for a user when invalidating user cache', async () => {
      const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }
      
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user.id) return user
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      // Load multiple scopes for same user
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-2' })
      await service.loadAcl(user.id, { tenantId: 'tenant-2', organizationId: 'org-1' })
      
      const callsAfterLoad = em.findOne.mock.calls.length
      
      // Verify cache is working
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterLoad) // No new calls
      
      // Invalidate user cache
      await service.invalidateUserCache(user.id)
      
      // All scopes should require fresh queries
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-2' })
      await service.loadAcl(user.id, { tenantId: 'tenant-2', organizationId: 'org-1' })
      
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterLoad + 7) // Global check once, then 3 scoped projections reload user + ACL
    })

    it('should not affect other users when invalidating specific user cache', async () => {
      const user1 = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }
      const user2 = { id: 'user-2', tenantId: 'tenant-1', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user1.id) return user1
        if (entity === User && where?.id === user2.id) return user2
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: null })
      await service.loadAcl(user2.id, { tenantId: 'tenant-1', organizationId: null })
      
      const callsAfterLoad = em.findOne.mock.calls.length
      
      await service.invalidateUserCache(user1.id)
      
      // User1 should query again
      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: null })
      expect(em.findOne.mock.calls.length).toBeGreaterThan(callsAfterLoad)
      
      const callsAfterUser1 = em.findOne.mock.calls.length
      
      // User2 should still be cached
      await service.loadAcl(user2.id, { tenantId: 'tenant-1', organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterUser1) // No new calls
    })

    it('should invalidate cache for all users in a tenant', async () => {
      const user1 = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }
      const user2 = { id: 'user-2', tenantId: 'tenant-1', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user1.id) return user1
        if (entity === User && where?.id === user2.id) return user2
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: null })
      await service.loadAcl(user2.id, { tenantId: 'tenant-1', organizationId: null })
      
      const initialCalls = em.findOne.mock.calls.length
      
      await service.invalidateTenantCache('tenant-1')
      
      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: null })
      await service.loadAcl(user2.id, { tenantId: 'tenant-1', organizationId: null })

      expect(em.findOne).toHaveBeenCalledTimes(initialCalls + callsForScopes(1) * 2) // Both users queried again (first load per user)
    })

    // Issue #2259 — the resolved OrganizationScope (directory) cache derives its
    // accessible-org set from the same ACL/role grants the RBAC cache holds.
    // RBAC invalidation must therefore also drop the matching org-scope entries,
    // so the cross-request scope TTL can be enabled without serving stale scope
    // after a membership change.
    it('invalidateUserCache also drops org-scope:user entries', async () => {
      const key = 'org-scope:user-1:tenant-1:none:none'
      const scope = { selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant-1' }
      await cache.set(key, scope, { ttl: 60_000, tags: [buildOrgScopeUserCacheTag('user-1')] })
      expect(await cache.get(key)).not.toBeNull()

      await service.invalidateUserCache('user-1')

      expect(await cache.get(key)).toBeNull()
    })

    it('invalidateTenantCache also drops org-scope:tenant entries', async () => {
      const key = 'org-scope:user-9:tenant-1:none:none'
      const scope = { selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant-1' }
      await cache.set(key, scope, { ttl: 60_000, tags: [buildOrgScopeTenantCacheTag('tenant-1')] })
      expect(await cache.get(key)).not.toBeNull()

      await service.invalidateTenantCache('tenant-1')

      expect(await cache.get(key)).toBeNull()
    })

    it('should not affect other tenants when invalidating specific tenant cache', async () => {
      const user1 = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }
      const user2 = { id: 'user-2', tenantId: 'tenant-2', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user1.id) return user1
        if (entity === User && where?.id === user2.id) return user2
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: null })
      await service.loadAcl(user2.id, { tenantId: 'tenant-2', organizationId: null })
      
      const callsAfterLoad = em.findOne.mock.calls.length
      
      await service.invalidateTenantCache('tenant-1')
      
      // Tenant-1 user should query again
      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: null })
      expect(em.findOne.mock.calls.length).toBeGreaterThan(callsAfterLoad)
      
      const callsAfterTenant1 = em.findOne.mock.calls.length
      
      // Tenant-2 user should still be cached
      await service.loadAcl(user2.id, { tenantId: 'tenant-2', organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterTenant1) // No new calls
    })

    it('should handle invalidating tenant cache with null tenant entries', async () => {
      const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user.id) return user
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      // Load with explicit tenant and with null tenant
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: null })
      await service.loadAcl(user.id, { tenantId: null, organizationId: null })
      
      const callsAfterLoad = em.findOne.mock.calls.length
      
      await service.invalidateTenantCache('tenant-1')
      
      // Tenant-1 entry should be invalidated
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: null })
      expect(em.findOne.mock.calls.length).toBeGreaterThan(callsAfterLoad)
      
      const callsAfterInvalidation = em.findOne.mock.calls.length
      
      // Null tenant entry should still be cached
      await service.loadAcl(user.id, { tenantId: null, organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterInvalidation) // No new calls
    })

    it('should invalidate cache for all users in an organization', async () => {
      const user1 = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user1.id) return user1
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      
      const initialCalls = em.findOne.mock.calls.length
      
      await service.invalidateOrganizationCache('org-1')
      
      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: 'org-1' })

      expect(em.findOne).toHaveBeenCalledTimes(initialCalls + 2) // User queried again
    })

    it('should not affect other organizations when invalidating specific organization cache', async () => {
      const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user.id) return user
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-2' })
      
      const callsAfterLoad = em.findOne.mock.calls.length
      
      await service.invalidateOrganizationCache('org-1')
      
      // Org-1 entry should query again
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(em.findOne.mock.calls.length).toBeGreaterThan(callsAfterLoad)
      
      const callsAfterOrg1 = em.findOne.mock.calls.length
      
      // Org-2 entry should still be cached
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-2' })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterOrg1) // No new calls
    })

    it('should handle invalidating organization cache with null organization entries', async () => {
      const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user.id) return user
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      // Load with explicit org and with null org
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: null })
      
      const callsAfterLoad = em.findOne.mock.calls.length
      
      await service.invalidateOrganizationCache('org-1')
      
      // Org-1 entry should be invalidated
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(em.findOne.mock.calls.length).toBeGreaterThan(callsAfterLoad)
      
      const callsAfterInvalidation = em.findOne.mock.calls.length
      
      // Null org entry should still be cached
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterInvalidation) // No new calls
    })

    it('should invalidate all cache entries with invalidateAllCache', async () => {
      const user1 = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }
      const user2 = { id: 'user-2', tenantId: 'tenant-2', organizationId: 'org-2' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user1.id) return user1
        if (entity === User && where?.id === user2.id) return user2
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      // Load multiple cache entries
      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: 'org-2' })
      await service.loadAcl(user2.id, { tenantId: 'tenant-2', organizationId: 'org-1' })
      await service.loadAcl(user2.id, { tenantId: 'tenant-2', organizationId: 'org-2' })
      
      const callsAfterLoad = em.findOne.mock.calls.length
      
      // Verify cache is working
      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterLoad) // No new calls
      
      // Invalidate all cache
      await service.invalidateAllCache()
      
      // All entries should require fresh queries
      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      await service.loadAcl(user1.id, { tenantId: 'tenant-1', organizationId: 'org-2' })
      await service.loadAcl(user2.id, { tenantId: 'tenant-2', organizationId: 'org-1' })
      await service.loadAcl(user2.id, { tenantId: 'tenant-2', organizationId: 'org-2' })
      
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterLoad + 10) // Global check per user, then both users reload two scoped projections each
    })

    it('should handle invalidating non-existent user cache gracefully', async () => {
      const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user.id) return user
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: null })
      
      // Should not throw
      await expect(service.invalidateUserCache('non-existent-user')).resolves.not.toThrow()
      
      // Original cache should still work
      const callsBeforeReload = em.findOne.mock.calls.length
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsBeforeReload) // No new calls
    })

    it('should handle invalidating non-existent tenant cache gracefully', async () => {
      const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user.id) return user
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: null })
      
      // Should not throw
      await expect(service.invalidateTenantCache('non-existent-tenant')).resolves.not.toThrow()
      
      // Original cache should still work
      const callsBeforeReload = em.findOne.mock.calls.length
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsBeforeReload) // No new calls
    })

    it('should handle invalidating non-existent organization cache gracefully', async () => {
      const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user.id) return user
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      
      // Should not throw
      await expect(service.invalidateOrganizationCache('non-existent-org')).resolves.not.toThrow()
      
      // Original cache should still work
      const callsBeforeReload = em.findOne.mock.calls.length
      await service.loadAcl(user.id, { tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(em.findOne).toHaveBeenCalledTimes(callsBeforeReload) // No new calls
    })

    it('should respect cache TTL and refetch after expiration', async () => {
      jest.useFakeTimers()
      jest.setSystemTime(new Date('2025-01-01T00:00:00.000Z'))
      const shortTtlCache = createMemoryStrategy()
      const shortTtlService = new RbacService(em as any, shortTtlCache)
      shortTtlService.setCacheTtl(100) // 100ms TTL
      
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await shortTtlService.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      const callsAfterFirst = em.findOne.mock.calls.length

      await shortTtlService.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterFirst) // Still cached

      await jest.advanceTimersByTimeAsync(150) // Wait for cache to expire

      await shortTtlService.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterFirst + 2) // Refetched (user + ACL queries)
      jest.useRealTimers()
    })

    it('should use custom TTL when configured via setCacheTtl', async () => {
      jest.useFakeTimers()
      jest.setSystemTime(new Date('2025-01-01T00:00:00.000Z'))
      const customTtlCache = createMemoryStrategy()
      const customTtlService = new RbacService(em as any, customTtlCache)
      customTtlService.setCacheTtl(50) // 50ms TTL
      
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl) {
          return { isSuperAdmin: false, featuresJson: ['test.feature'], organizationsJson: null }
        }
        return null
      })

      await customTtlService.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      const callsAfterFirst = em.findOne.mock.calls.length

      // Should still be cached at 40ms
      await jest.advanceTimersByTimeAsync(40)
      await customTtlService.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterFirst)

      // Should expire after 60ms total
      await jest.advanceTimersByTimeAsync(25)
      await customTtlService.loadAcl(baseUser.id!, { tenantId: null, organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterFirst + 2)
      jest.useRealTimers()
    })

    it('should cache empty ACL results for unknown users', async () => {
      em.findOne.mockImplementation(async (entity: any) => {
        if (entity === User) return null
        return null
      })

      await service.loadAcl('unknown-user', { tenantId: null, organizationId: null })
      const callsAfterFirst = em.findOne.mock.calls.length

      // Second call should be cached
      await service.loadAcl('unknown-user', { tenantId: null, organizationId: null })
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterFirst) // No new calls
    })

    it('should properly cache complex role aggregations', async () => {
      const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }
      const roleA: Partial<Role> = { id: 'role-a' }
      const roleB: Partial<Role> = { id: 'role-b' }
      const links: Array<Partial<UserRole>> = [
        { role: roleA as any },
        { role: roleB as any },
      ]
      const racls: Array<Partial<RoleAcl>> = [
        { role: roleA as any, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['feature1', 'feature2'], organizationsJson: ['org-1'] },
        { role: roleB as any, tenantId: 'tenant-1', isSuperAdmin: false, featuresJson: ['feature3'], organizationsJson: ['org-2'] },
      ]

      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === user.id) return user
        if (entity === UserAcl) return null
        return null
      })
      em.find.mockImplementation(async (entity: any, where: any) => {
        if (entity === UserRole && where?.user === user.id) return links
        if (entity === RoleAcl && where?.tenantId === 'tenant-1') return racls
        return []
      })

      const acl1 = await service.loadAcl(user.id, { tenantId: null, organizationId: null })
      const callsAfterFirst = em.findOne.mock.calls.length + em.find.mock.calls.length

      // Verify aggregation is correct
      expect(acl1.features.sort()).toEqual(['feature1', 'feature2', 'feature3'])
      expect(new Set(acl1.organizations || [])).toEqual(new Set(['org-1', 'org-2']))

      // Second call should be fully cached
      const acl2 = await service.loadAcl(user.id, { tenantId: null, organizationId: null })
      const callsAfterSecond = em.findOne.mock.calls.length + em.find.mock.calls.length
      
      expect(callsAfterSecond).toBe(callsAfterFirst) // No additional queries
      expect(acl2).toEqual(acl1)
    })

    it('should handle userHasAllFeatures with cached results', async () => {
      em.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity === User && where?.id === baseUser.id) return baseUser
        if (entity === UserAcl && where?.user === baseUser.id) {
          return { isSuperAdmin: false, featuresJson: ['test.feature', 'another.feature'], organizationsJson: null }
        }
        return null
      })

      // First call loads and caches
      const hasFeatures1 = await service.userHasAllFeatures(baseUser.id!, ['test.feature'], { tenantId: null, organizationId: null })
      const callsAfterFirst = em.findOne.mock.calls.length

      // Second call uses cache
      const hasFeatures2 = await service.userHasAllFeatures(baseUser.id!, ['another.feature'], { tenantId: null, organizationId: null })
      
      expect(hasFeatures1).toBe(true)
      expect(hasFeatures2).toBe(true)
      expect(em.findOne).toHaveBeenCalledTimes(callsAfterFirst) // No new queries
    })
  })

  // Regression cover for the tenant binding on super-admin grants. These build a
  // tiny in-memory table and evaluate the real filter the service emits, rather
  // than keying a mock on the fields the test already expects — otherwise the
  // test cannot tell a filter that was applied from one that was not.
  describe('super-admin grant tenant binding', () => {
    type Row = Record<string, unknown>

    const idOf = (value: unknown): string | null => {
      if (typeof value === 'string') return value
      if (value && typeof value === 'object') {
        const id = (value as { id?: unknown }).id
        if (typeof id === 'string') return id
      }
      return null
    }

    const matches = (where: unknown, row: Row): boolean => {
      if (!where || typeof where !== 'object') return true
      return Object.entries(where as Row).every(([key, expected]) => {
        const actual = row[key]
        if (expected && typeof expected === 'object' && Array.isArray((expected as { $in?: unknown }).$in)) {
          const wanted = (expected as { $in: unknown[] }).$in.map((value) => idOf(value))
          return wanted.includes(idOf(actual))
        }
        if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
          // Relation sub-filter, e.g. `role: { tenantId, deletedAt: null }`.
          return actual && typeof actual === 'object' ? matches(expected, actual) : false
        }
        if (typeof expected === 'string' && actual && typeof actual === 'object') {
          return idOf(actual) === expected
        }
        if (expected === null) return actual === null || actual === undefined
        return actual === expected
      })
    }

    /** Wire `em.findOne` / `em.find` to evaluate the service's real filters. */
    const seed = (tables: Map<unknown, Row[]>) => {
      const rowsFor = (entity: unknown) => tables.get(entity) ?? []
      em.findOne.mockImplementation(async (entity: unknown, where: unknown) =>
        rowsFor(entity).find((row) => matches(where, row)) ?? null)
      em.find.mockImplementation(async (entity: unknown, where: unknown) =>
        rowsFor(entity).filter((row) => matches(where, row)))
    }

    const user: Row = { id: 'user-1', tenantId: 'tenant-home', organizationId: 'org-1', deletedAt: null }

    it('ignores a user-level super-admin grant stamped with a foreign tenant', async () => {
      seed(new Map<unknown, Row[]>([
        [User, [user]],
        // The row is real, live and flagged — it simply is not this user's own
        // tenant's grant. Before the tenant binding it conferred `['*']` in
        // every scope, so one mis-stamped row was a platform escalation.
        [UserAcl, [{
          user, tenantId: 'tenant-other', isSuperAdmin: true,
          featuresJson: [], organizationsJson: null, deletedAt: null,
        }]],
        [UserRole, []],
        [RoleAcl, []],
      ]))

      await expect(service.loadAcl('user-1', { tenantId: 'tenant-home', organizationId: 'org-1' }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
    })

    it('keeps a home-tenant super-admin grant global across every scope', async () => {
      // The anti-regression half: binding the grant to the user's own tenant
      // must not stop a platform super-admin working inside a customer tenant,
      // which is what the tenant switcher does on every cross-tenant view.
      seed(new Map<unknown, Row[]>([
        [User, [user]],
        [UserAcl, [{
          user, tenantId: 'tenant-home', isSuperAdmin: true,
          featuresJson: [], organizationsJson: null, deletedAt: null,
        }]],
        [UserRole, []],
        [RoleAcl, []],
      ]))

      await expect(service.loadAcl('user-1', { tenantId: 'tenant-customer', organizationId: 'org-99' }))
        .resolves.toEqual({ isSuperAdmin: true, features: ['*'], organizations: null })
    })

    it('ignores a role-level super-admin grant whose ACL row is stamped with a foreign tenant', async () => {
      const role: Row = { id: 'role-a', tenantId: 'tenant-home', deletedAt: null }
      seed(new Map<unknown, Row[]>([
        [User, [user]],
        [UserAcl, []],
        [UserRole, [{ user, role, deletedAt: null }]],
        // Production shape: one role, two ACL rows, one of them stamped with a
        // tenant that is not the role's. Only the correctly stamped one counts.
        [RoleAcl, [{
          role, tenantId: 'tenant-other', isSuperAdmin: true,
          featuresJson: [], organizationsJson: null, deletedAt: null,
        }]],
      ]))

      await expect(service.loadAcl('user-1', { tenantId: 'tenant-home', organizationId: 'org-1' }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
    })

    it('ignores a super-admin role that belongs to another tenant', async () => {
      const foreignRole: Row = { id: 'role-foreign', tenantId: 'tenant-other', deletedAt: null }
      seed(new Map<unknown, Row[]>([
        [User, [user]],
        [UserAcl, []],
        [UserRole, [{ user, role: foreignRole, deletedAt: null }]],
        [RoleAcl, [{
          role: foreignRole, tenantId: 'tenant-other', isSuperAdmin: true,
          featuresJson: [], organizationsJson: null, deletedAt: null,
        }]],
      ]))

      await expect(service.loadAcl('user-1', { tenantId: 'tenant-home', organizationId: 'org-1' }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
    })

    it('ignores a soft-deleted user-level super-admin grant', async () => {
      seed(new Map<unknown, Row[]>([
        [User, [user]],
        [UserAcl, [{
          user, tenantId: 'tenant-home', isSuperAdmin: true,
          featuresJson: [], organizationsJson: null,
          createdAt: new Date('2026-01-01'), deletedAt: new Date('2026-02-01'),
        }]],
        [UserRole, []],
        [RoleAcl, []],
      ]))

      // Neither the global path nor the scoped per-user read may answer from a
      // revoked override, so the user falls through to their (empty) roles.
      await expect(service.loadAcl('user-1', { tenantId: 'tenant-home', organizationId: 'org-1' }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
    })

    it('ignores a soft-deleted role-level super-admin grant', async () => {
      const role: Row = { id: 'role-a', tenantId: 'tenant-home', deletedAt: null }
      seed(new Map<unknown, Row[]>([
        [User, [user]],
        [UserAcl, []],
        [UserRole, [{ user, role, deletedAt: null }]],
        [RoleAcl, [{
          role, tenantId: 'tenant-home', isSuperAdmin: true,
          featuresJson: [], organizationsJson: null,
          createdAt: new Date('2026-01-01'), deletedAt: new Date('2026-02-01'),
        }]],
      ]))

      await expect(service.loadAcl('user-1', { tenantId: 'tenant-home', organizationId: 'org-1' }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
    })

    it('resolves the per-user ACL with an explicit ordering', async () => {
      // A shape assertion, deliberately: the ordering is applied by Postgres, so
      // a mocked EntityManager cannot demonstrate WHICH row wins. What it can
      // demonstrate is that the service asks for an order at all — the absence
      // of one is the defect, and it is invisible in any single-row fixture.
      seed(new Map<unknown, Row[]>([
        [User, [user]],
        [UserAcl, [{
          user, tenantId: 'tenant-home', isSuperAdmin: false,
          featuresJson: ['documents.view'], organizationsJson: null,
          createdAt: new Date('2026-01-01'), deletedAt: null,
        }]],
        [UserRole, []],
        [RoleAcl, []],
      ]))

      await service.loadAcl('user-1', { tenantId: 'tenant-home', organizationId: 'org-1' })

      const scopedRead = em.findOne.mock.calls.find((call) => {
        const [entity, where] = call as unknown[]
        return entity === UserAcl
          && !!where
          && typeof where === 'object'
          && (where as { isSuperAdmin?: unknown }).isSuperAdmin === undefined
      })
      expect(scopedRead).toBeDefined()
      expect(scopedRead![1]).toMatchObject({ tenantId: 'tenant-home', deletedAt: null })
      expect(scopedRead![2]).toMatchObject({ orderBy: { createdAt: 'desc', id: 'desc' } })
    })

    it('grants nothing to a user with no tenant of their own', async () => {
      const tenantless: Row = { id: 'user-2', tenantId: null, organizationId: null, deletedAt: null }
      seed(new Map<unknown, Row[]>([
        [User, [tenantless]],
        [UserAcl, [{
          user: tenantless, tenantId: 'tenant-other', isSuperAdmin: true,
          featuresJson: [], organizationsJson: null, deletedAt: null,
        }]],
        [UserRole, []],
        [RoleAcl, []],
      ]))

      await expect(service.loadAcl('user-2', { tenantId: null, organizationId: null }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: null })
    })

    it('grants nothing when the grant outlives the user row it names', async () => {
      // The check now runs after the user load, so a `user_acls` row left behind
      // by a hard-deleted user no longer confers anything.
      seed(new Map<unknown, Row[]>([
        [User, []],
        [UserAcl, [{
          user: { id: 'ghost' }, tenantId: 'tenant-home', isSuperAdmin: true,
          featuresJson: [], organizationsJson: null, deletedAt: null,
        }]],
        [UserRole, []],
        [RoleAcl, []],
      ]))

      await expect(service.loadAcl('ghost', { tenantId: 'tenant-home', organizationId: 'org-1' }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: null })
    })

    it('ignores a super-admin role reached through a soft-deleted assignment', async () => {
      const role: Row = { id: 'role-a', tenantId: 'tenant-home', deletedAt: null }
      seed(new Map<unknown, Row[]>([
        [User, [user]],
        [UserAcl, []],
        [UserRole, [{ user, role, deletedAt: new Date('2026-08-01T00:00:00Z') }]],
        [RoleAcl, [{ role, tenantId: 'tenant-home', isSuperAdmin: true, deletedAt: null }]],
      ]))

      await expect(service.loadAcl('user-1', { tenantId: 'tenant-home', organizationId: 'org-1' }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
    })

    it('ignores a soft-deleted super-admin role', async () => {
      const role: Row = {
        id: 'role-a',
        tenantId: 'tenant-home',
        deletedAt: new Date('2026-08-01T00:00:00Z'),
      }
      seed(new Map<unknown, Row[]>([
        [User, [user]],
        [UserAcl, []],
        [UserRole, [{ user, role, deletedAt: null }]],
        [RoleAcl, [{ role, tenantId: 'tenant-home', isSuperAdmin: true, deletedAt: null }]],
      ]))

      await expect(service.loadAcl('user-1', { tenantId: 'tenant-home', organizationId: 'org-1' }))
        .resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [] })
    })
  })

  describe('read-replica routing safety', () => {
    afterEach(() => {
      registerReadReplicaRouter(undefined)
    })

    it('pins DB-backed RBAC and organization-scope authorization lookups to the primary inside a read-replica scope', async () => {
      registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
      const observedDbEligibility: Array<{ op: string; eligible: boolean }> = []
      const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const tenantId = 'tenant-1'
      const user = { id: 'user-1', tenantId, organizationId: orgId }
      const role = { id: 'role-1', tenantId, deletedAt: null }

      em.findOne.mockImplementation(async (entity: unknown) => {
        observedDbEligibility.push({ op: 'findOne', eligible: isReadReplicaEligible() })
        if (entity === User) return user
        return null
      })
      em.find.mockImplementation(async (entity: unknown) => {
        observedDbEligibility.push({ op: 'find', eligible: isReadReplicaEligible() })
        if (entity === User) return [user]
        if (entity === UserRole) return [{ user, role, deletedAt: null }]
        if (entity === RoleAcl) {
          return [{ role, tenantId, isSuperAdmin: false, featuresJson: ['customers.people.view'], organizationsJson: [orgId], deletedAt: null }]
        }
        if (entity === Organization) return [{ id: orgId, ancestorIds: [], descendantIds: [] }]
        return []
      })

      const uncachedService = new RbacService(em as any, undefined, organizationHierarchyService)
      const container = createContainer()
      container.register({
        em: asValue(em),
        rbacService: asValue(uncachedService),
      })

      await withReadReplica(async () => {
        expect(isReadReplicaEligible()).toBe(true)

        await uncachedService.loadAcl('user-1', { tenantId, organizationId: orgId })
        expect(isReadReplicaEligible()).toBe(true)

        await uncachedService.loadAclWithEntityManager(em as any, 'user-1', { tenantId, organizationId: orgId })
        expect(isReadReplicaEligible()).toBe(true)

        await uncachedService.tenantHasFeature(tenantId, 'customers.people.view', { organizationId: orgId })
        expect(isReadReplicaEligible()).toBe(true)

        await uncachedService.filterUsersByOrganizationAccess(['user-1'], { tenantId, organizationId: orgId })
        expect(isReadReplicaEligible()).toBe(true)

        await uncachedService.loadOrganizationAcls('user-1', tenantId, [orgId])
        expect(isReadReplicaEligible()).toBe(true)

        await uncachedService.resolveFeatureOrganizationAccess('user-1', ['customers.people.view'], { tenantId })
        expect(isReadReplicaEligible()).toBe(true)

        await resolveOrganizationScopeForRequest({
          container,
          auth: { sub: 'user-1', tenantId, orgId, roles: [] } as any,
          selectedId: orgId,
        })
        expect(isReadReplicaEligible()).toBe(true)

        await resolveFeatureScopedOrganizationIds({
          em: em as any,
          rbac: uncachedService,
          subject: 'user-1',
          tenantId,
          organizationIds: [orgId],
          requiredFeatures: ['customers.people.view'],
        })
        expect(isReadReplicaEligible()).toBe(true)
      }, { source: 'api', module: 'auth' })

      expect(observedDbEligibility.length).toBeGreaterThan(0)
      expect(observedDbEligibility.every((entry) => entry.eligible === false)).toBe(true)
    })
  })

})
