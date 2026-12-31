/** @jest-environment node */

import { describe, expect, it, jest } from '@jest/globals'
import { createCacheService, createMemoryStrategy, runWithCacheTenant } from '@open-mercato/cache'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { AccessScopeGrant } from '../data/entities'
import { EnterpriseRbacService } from '../services/enterpriseRbacService'
import {
  assignment,
  candidates,
  createEm,
  createHierarchy,
  grant,
  ORG_A,
  ORG_A_CHILD,
  ORG_B,
  ORG_C,
  organizations,
  roleAcl,
  TENANT,
  user,
  type Dataset,
} from './support/rbacFixture'

const OTHER_TENANT = '90000000-0000-4000-8000-000000000009'
const ORG_DELETED = '20000000-0000-4000-8000-0000000000ff'

function buildService(data: Dataset, cache = createMemoryStrategy()) {
  const em = createEm(data)
  const service = new EnterpriseRbacService(em, cache, createHierarchy(data))
  return { service, em, cache }
}

describe('EnterpriseRbacService C3 overrides, tenantWide & includeDeletedOrganization', () => {
  const baseDataset = (): Dataset => ({
    users: [user('u-scoped', ORG_A), user('u-global', ORG_A), user('u-other', ORG_B)],
    userAcls: [],
    userRoles: [
      assignment('ua-1', 'u-scoped', 'r-sales'),
      assignment('ua-2', 'u-global', 'r-global'),
      assignment('ua-3', 'u-other', 'r-sales'),
    ],
    roleAcls: [
      roleAcl('r-sales', ['customers.deals.view', 'customers.deals.manage'], null),
      roleAcl('r-global', ['customers.deals.view'], null),
    ],
    organizations: [
      ...organizations,
      { id: ORG_DELETED, name: 'Archived Child', tenant: TENANT, ancestorIds: [ORG_A], deletedAt: new Date('2026-01-01T00:00:00Z') },
    ],
    apiKeys: [],
    grants: [
      grant({
        subjectKind: 'role_assignment',
        subjectId: 'u-scoped',
        roleId: 'r-sales',
        featurePatterns: ['customers.deals.manage'],
        organizationIds: [ORG_A],
        includeDescendants: true,
        replacesGeneral: true,
      }),
      grant({
        subjectKind: 'role_assignment',
        subjectId: 'u-scoped',
        roleId: 'r-sales',
        featurePatterns: ['customers.deals.view'],
        organizationIds: null,
        includeDescendants: true,
        replacesGeneral: false,
      }),
      grant({
        subjectKind: 'role_assignment',
        subjectId: 'u-other',
        roleId: 'r-sales',
        organizationIds: [ORG_B],
        replacesGeneral: true,
      }),
    ],
  })

  it('honors scope.tenantWide and scope.includeDeletedOrganization in loadAcl and loadAclWithEntityManager', async () => {
    const { service, em } = buildService(baseDataset())

    const tenantWideAcl = await service.loadAcl('u-scoped', { tenantId: TENANT, organizationId: null, tenantWide: true })
    expect(tenantWideAcl.features).toContain('customers.deals.view')
    expect(tenantWideAcl.features).not.toContain('customers.deals.manage')

    const activeChildAcl = await service.loadAclWithEntityManager(em, 'u-scoped', {
      tenantId: TENANT,
      organizationId: ORG_DELETED,
      includeDeletedOrganization: false,
    })
    expect(activeChildAcl.features).not.toContain('customers.deals.manage')

    const deletedChildAcl = await service.loadAclWithEntityManager(em, 'u-scoped', {
      tenantId: TENANT,
      organizationId: ORG_DELETED,
      includeDeletedOrganization: true,
    })
    expect(deletedChildAcl.features).toContain('customers.deals.manage')
  })

  it('overrides loadAclsForOrganizationsWithEntityManager and loadOrganizationAcls with AccessScopeGrant awareness', async () => {
    const { service, em } = buildService(baseDataset())

    const byOrg = await service.loadAclsForOrganizationsWithEntityManager(em, 'u-scoped', {
      tenantId: TENANT,
      organizationIds: [null, ORG_A, ORG_A_CHILD, ORG_B],
    })
    expect(byOrg.get(null)?.features).toEqual(['customers.deals.view'])
    expect(byOrg.get(ORG_A)?.features).toEqual(expect.arrayContaining(['customers.deals.view', 'customers.deals.manage']))
    expect(byOrg.get(ORG_A_CHILD)?.features).toEqual(expect.arrayContaining(['customers.deals.view', 'customers.deals.manage']))
    expect(byOrg.get(ORG_B)?.features).toEqual(['customers.deals.view'])

    const orgAcls = await service.loadOrganizationAcls('u-other', TENANT, null)
    expect(orgAcls.has(null)).toBe(false)
    expect(orgAcls.has(ORG_A)).toBe(false)
    expect(orgAcls.get(ORG_B)?.features).toEqual(expect.arrayContaining(['customers.deals.view', 'customers.deals.manage']))
  })

  it('overrides resolveFeatureOrganizationAccessWithEntityManager, loadAclsForUsersWithEntityManager, filterUsersByOrganizationAccess, and filterUsersByOrganizationFeatures', async () => {
    const { service, em } = buildService(baseDataset())

    const manageAccess = await service.resolveFeatureOrganizationAccessWithEntityManager(
      em,
      'u-scoped',
      ['customers.deals.manage'],
      { tenantId: TENANT },
    )
    expect(manageAccess.unrestricted).toBe(false)
    expect(manageAccess.filterOrganizationIds(candidates)).toEqual([ORG_A, ORG_A_CHILD])

    const userAclsInOrgA = await service.loadAclsForUsersWithEntityManager(
      em,
      ['u-scoped', 'u-global', 'u-other'],
      { tenantId: TENANT, organizationId: ORG_A },
    )
    expect(userAclsInOrgA.get('u-scoped')?.features).toContain('customers.deals.manage')
    expect(userAclsInOrgA.get('u-global')?.features).toContain('customers.deals.view')
    expect(userAclsInOrgA.get('u-other')?.features).toEqual([])

    const orgAUsers = await service.filterUsersByOrganizationAccess(['u-scoped', 'u-global', 'u-other'], {
      tenantId: TENANT,
      organizationId: ORG_A,
    })
    expect(orgAUsers).toEqual(['u-scoped', 'u-global'])

    const orgBManageUsers = await service.filterUsersByOrganizationFeatures(
      ['u-scoped', 'u-global', 'u-other'],
      { tenantId: TENANT, organizationId: ORG_B },
      ['customers.deals.manage'],
    )
    expect(orgBManageUsers).toEqual(['u-other'])
  })
})

describe('EnterpriseRbacService H1 wildcard carving and narrowing', () => {
  it('carves module.* in projectAcl and intersects narrower replacing/restriction grants on wildcard queries', async () => {
    const data: Dataset = {
      users: [user('u-wild', ORG_A)],
      userAcls: [],
      userRoles: [assignment('ua-w', 'u-wild', 'r-crm')],
      roleAcls: [roleAcl('r-crm', ['customers.*'], null)],
      organizations,
      apiKeys: [],
      grants: [
        grant({
          subjectKind: 'role_assignment',
          subjectId: 'u-wild',
          roleId: 'r-crm',
          featurePatterns: ['customers.*'],
          organizationIds: null,
          includeDescendants: true,
          replacesGeneral: false,
        }),
        grant({
          subjectKind: 'role_assignment',
          subjectId: 'u-wild',
          roleId: 'r-crm',
          featurePatterns: ['customers.deals.manage'],
          organizationIds: [ORG_A],
          replacesGeneral: true,
          restrictions: { sales_pipeline: ['pipe-1'] },
        }),
      ],
    }
    const { service } = buildService(data)

    const orgBAcl = await service.loadAcl('u-wild', { tenantId: TENANT, organizationId: ORG_B })
    expect(orgBAcl.features).not.toContain('customers.*')
    expect(orgBAcl.features).not.toContain('customers.deals.manage')

    const wildcardAccess = await service.resolveFeatureOrganizationAccess('u-wild', ['customers.*'], { tenantId: TENANT })
    expect(wildcardAccess.unrestricted).toBe(false)
    expect(wildcardAccess.filterOrganizationIds(candidates)).toEqual([ORG_A])

    const wildcardRestrictions = await service.resolveFeatureRestrictionScope('u-wild', ['customers.*'], { tenantId: TENANT })
    expect(wildcardRestrictions).toEqual({ sales_pipeline: ['pipe-1'] })
  })
})

describe('EnterpriseRbacService H3 actingUserId and standalone API keys', () => {
  const apiKeyDataset = (): Dataset => ({
    users: [user('u-owner', ORG_A)],
    userAcls: [],
    userRoles: [assignment('ua-owner', 'u-owner', 'r-deals')],
    roleAcls: [
      roleAcl('r-deals', ['customers.deals.view', 'customers.deals.manage', 'customers.deals.view_all'], null),
      roleAcl('r-service', ['customers.deals.view', 'customers.deals.view_all'], null),
    ],
    organizations,
    apiKeys: [
      {
        id: 'key-acting',
        tenantId: TENANT,
        organizationId: null,
        rolesJson: ['r-deals'],
        sessionUserId: null,
        actingUserId: 'u-owner',
        expiresAt: null,
        deletedAt: null,
      },
      {
        id: 'key-mismatch',
        tenantId: TENANT,
        organizationId: null,
        rolesJson: ['r-deals'],
        sessionUserId: 'u-owner',
        actingUserId: 'u-other',
        expiresAt: null,
        deletedAt: null,
      },
      {
        id: 'key-expired',
        tenantId: TENANT,
        organizationId: null,
        rolesJson: ['r-deals'],
        sessionUserId: null,
        actingUserId: 'u-owner',
        expiresAt: new Date('2020-01-01T00:00:00Z'),
        deletedAt: null,
      },
      {
        id: 'key-standalone',
        tenantId: TENANT,
        organizationId: ORG_B,
        rolesJson: ['r-service'],
        sessionUserId: null,
        actingUserId: null,
        expiresAt: null,
        deletedAt: null,
      },
    ],
    grants: [
      grant({
        subjectKind: 'role_assignment',
        subjectId: 'u-owner',
        roleId: 'r-deals',
        organizationIds: [ORG_A],
        replacesGeneral: true,
        restrictions: { sales_pipeline: ['pipe-north'] },
      }),
      grant({
        subjectKind: 'role',
        subjectId: 'r-service',
        organizationIds: [ORG_A, ORG_B],
        replacesGeneral: true,
        restrictions: { sales_pipeline: ['pipe-service'] },
      }),
    ],
  })

  it('enforces owner AccessScopeGrants on actingUserId delegated keys and fails closed on mismatch/expiry/cross-tenant', async () => {
    const { service } = buildService(apiKeyDataset())

    expect(await service.userHasAllFeatures('api_key:key-acting', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_A })).toBe(true)
    expect(await service.userHasAllFeatures('api_key:key-acting', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_B })).toBe(false)

    const actingRow = await service.resolveRowAccessScope('api_key:key-acting', ['customers.deals.view'], { tenantId: TENANT })
    expect(actingRow).toEqual({
      subjectId: 'u-owner',
      scope: { organizations: [ORG_A], restrictions: { sales_pipeline: ['pipe-north'] } },
    })

    expect(await service.userHasAllFeatures('api_key:key-mismatch', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_A })).toBe(false)
    expect(await service.resolveRowAccessScope('api_key:key-mismatch', ['customers.deals.view'], { tenantId: TENANT })).toEqual({
      subjectId: null,
      scope: { organizations: [], restrictions: {} },
    })

    expect(await service.userHasAllFeatures('api_key:key-expired', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_A })).toBe(false)
    expect(await service.userHasAllFeatures('api_key:key-acting', ['customers.deals.view'], { tenantId: OTHER_TENANT, organizationId: ORG_A })).toBe(false)
  })

  it('evaluates role grants, org clamp, restrictions, and broad/field unlocks on standalone API keys with subjectId=null', async () => {
    const { service } = buildService(apiKeyDataset())

    expect(await service.userHasAllFeatures('api_key:key-standalone', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_B })).toBe(true)
    expect(await service.userHasAllFeatures('api_key:key-standalone', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_A })).toBe(false)
    expect(await service.userHasAllFeatures('api_key:key-standalone', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_C })).toBe(false)

    const rowScope = await service.resolveRowAccessScope('api_key:key-standalone', ['customers.deals.view'], { tenantId: TENANT })
    expect(rowScope).toEqual({
      subjectId: null,
      scope: { organizations: [ORG_B], restrictions: { sales_pipeline: ['pipe-service'] } },
    })

    const broad = await service.resolveRelationshipBroadScope('api_key:key-standalone', 'customers.deals.view_all', { tenantId: TENANT })
    expect(broad).toEqual({ subjectId: null, organizations: [ORG_B] })

    const fieldUnlock = await service.resolveFeatureOrganizationScope('api_key:key-standalone', ['customers.deals.view'], { tenantId: TENANT })
    expect(fieldUnlock).toEqual({ subjectId: null, organizations: [ORG_B] })
  })
})

describe('EnterpriseRbacService API keys whose roles and owner reach different companies', () => {
  const FEATURE = 'customers.deals.view'
  const dataset = (ownerOrganizations: string[] | null, roleOrganizations: string[] | null, keyOrganizationId: string | null = null): Dataset => ({
    users: [user('u-owner', ORG_A)],
    userAcls: [],
    userRoles: [assignment('ua-owner', 'u-owner', 'r-owner')],
    roleAcls: [roleAcl('r-key', [FEATURE], roleOrganizations), roleAcl('r-owner', [FEATURE], ownerOrganizations)],
    organizations,
    apiKeys: [{
      id: 'key-1',
      tenantId: TENANT,
      organizationId: keyOrganizationId,
      rolesJson: ['r-key'],
      sessionUserId: null,
      actingUserId: 'u-owner',
      expiresAt: null,
      deletedAt: null,
    }],
    grants: [grant({ subjectKind: 'role', subjectId: 'r-key', organizationIds: [ORG_A, ORG_B], replacesGeneral: true })],
  })
  const anyCompany = { tenantId: TENANT, organizationId: null }

  it.each([
    ['denies disjoint companies', dataset([ORG_C], null), false],
    ['allows a shared company', dataset([ORG_A], null), true],
    ['allows an owner without company limits', dataset(null, null), true],
    ['allows a key bound to a company the owner reaches', dataset([ORG_B], null, ORG_B), true],
    ['denies a key bound to a company the owner does not reach', dataset([ORG_C], null, ORG_B), false],
  ])('%s when no company is selected', async (_label, data, expected) => {
    const { service } = buildService(data)
    expect(await service.userHasAllFeatures('api_key:key-1', [FEATURE], anyCompany)).toBe(expected)
    expect(await service.userHasAllFeaturesWithEntityManager(createEm(data), 'api_key:key-1', [FEATURE], anyCompany)).toBe(expected)
  })

  const roleGrant = (roleId: string, organizationId: string) => grant({
    subjectKind: 'role', subjectId: roleId, organizationIds: [organizationId], includeDescendants: true, replacesGeneral: true,
  })
  it.each([
    ['both sides have scoped grants', dataset(null, null), [roleGrant('r-key', ORG_B), roleGrant('r-owner', ORG_B)]],
    ['only the key roles have scoped grants', dataset([ORG_DELETED], null), [roleGrant('r-key', ORG_B)]],
    ['only the owner has scoped grants', dataset(null, [ORG_DELETED]), [roleGrant('r-owner', ORG_B)]],
  ])('counts a shared deleted company only when asked to (%s)', async (_label, base, grants) => {
    const data = {
      ...base,
      grants,
      organizations: [
        ...organizations.filter((organization) => organization.id !== ORG_B),
        { id: ORG_B, tenant: TENANT, ancestorIds: [], deletedAt: new Date() },
        { id: ORG_DELETED, tenant: TENANT, ancestorIds: [ORG_B], deletedAt: new Date() },
      ],
    }
    const { service } = buildService(data)
    expect(await service.userHasAllFeatures('api_key:key-1', [FEATURE], anyCompany)).toBe(false)
    expect(await service.userHasAllFeatures('api_key:key-1', [FEATURE], { ...anyCompany, includeDeletedOrganization: true })).toBe(true)
    expect(await service.userHasAllFeaturesWithEntityManager(createEm(data), 'api_key:key-1', [FEATURE], { ...anyCompany, includeDeletedOrganization: true })).toBe(true)
  })

  it('loads the key and its role grants once per check', async () => {
    const data = dataset([ORG_A], null)
    const em = createEm(data)
    const findOne = jest.spyOn(em, 'findOne')
    const find = jest.spyOn(em, 'find')
    expect(await buildService(data).service.userHasAllFeaturesWithEntityManager(em, 'api_key:key-1', [FEATURE], anyCompany)).toBe(true)
    expect(findOne.mock.calls.filter(([entity]) => entity === (ApiKey as never))).toHaveLength(1)
    expect(find.mock.calls.filter(([entity, where]) => entity === (AccessScopeGrant as never) && (where as { subjectKind?: string }).subjectKind === 'role')).toHaveLength(1)
  })
})

describe('EnterpriseRbacService H7a cache-tenant partitioning and invalidation overrides', () => {
  it('evicts tenant-sealed access_scopes entries via invalidateUserCache, invalidateTenantCache, and invalidateAllCache', async () => {
    const data: Dataset = {
      users: [user('u-cache', ORG_A)],
      userAcls: [],
      userRoles: [assignment('ua-c', 'u-cache', 'r-c')],
      roleAcls: [roleAcl('r-c', ['customers.deals.view'], null)],
      organizations,
      apiKeys: [],
      grants: [
        grant({
          subjectKind: 'role_assignment',
          subjectId: 'u-cache',
          roleId: 'r-c',
          organizationIds: [ORG_A],
          replacesGeneral: true,
        }),
      ],
    }
    const partitionedCache = createCacheService({ strategy: 'memory' })
    const { service } = buildService(data, partitionedCache)

    // Populate cache while running outside any HTTP tenant context (worker/interceptor scenario)
    expect(await service.userHasAllFeatures('u-cache', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_B })).toBe(false)

    // Mutate underlying grant to allow ORG_B
    data.grants[0].organizationIds = [ORG_A, ORG_B]

    // Still cached before invalidation
    expect(await service.userHasAllFeatures('u-cache', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_B })).toBe(false)

    // Invalidate via core RbacService override from a different/null ambient tenant context
    await runWithCacheTenant(null, () => service.invalidateUserCache('u-cache', TENANT))
    expect(await service.userHasAllFeatures('u-cache', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_B })).toBe(true)

    // Mutate back and verify invalidateTenantCache
    data.grants[0].organizationIds = [ORG_A]
    await runWithCacheTenant(null, () => service.invalidateTenantCache(TENANT))
    expect(await service.userHasAllFeatures('u-cache', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_B })).toBe(false)

    // Mutate again and verify invalidateAllCache sweeps tenant-sealed entries from null ambient tenant
    data.grants[0].organizationIds = [ORG_A, ORG_B]
    expect(await service.userHasAllFeatures('u-cache', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_B })).toBe(false)
    await runWithCacheTenant(null, () => service.invalidateAllCache())
    expect(await service.userHasAllFeatures('u-cache', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_B })).toBe(true)
  })
})

describe('EnterpriseRbacService review regressions (M9 & m7)', () => {
  it('M9: intersects OSS ACL on the ungranted side for delegated API keys in resolveEffectiveOrganization and resolveRowAccessScope', async () => {
    const data: Dataset = {
      users: [user('u-owner', ORG_A)],
      userAcls: [],
      userRoles: [assignment('ua-owner', 'u-owner', 'r-owner')],
      roleAcls: [
        roleAcl('r-owner', ['customers.deals.view'], [ORG_A, ORG_B]),
        roleAcl('r-key-oss', ['customers.deals.view'], [ORG_A]),
        roleAcl('r-key-scoped', ['customers.deals.view'], [ORG_A, ORG_B]),
        roleAcl('r-owner-oss', ['customers.deals.view'], [ORG_B]),
      ],
      organizations,
      apiKeys: [
        // Case 1: Only owner has scoped grants ([ORG_A, ORG_B]); key role relies on OSS ACL ([ORG_A]).
        {
          id: 'key-owner-only-grants',
          tenantId: TENANT,
          organizationId: null,
          rolesJson: ['r-key-oss'],
          createdBy: 'u-owner',
          actingUserId: 'u-owner',
          expiresAt: null,
          deletedAt: null,
        },
        // Case 2: Only key role has scoped grants ([ORG_A, ORG_B]); owner relies on OSS ACL ([ORG_B]).
        {
          id: 'key-role-only-grants',
          tenantId: TENANT,
          organizationId: null,
          rolesJson: ['r-key-scoped'],
          createdBy: 'u-owner-oss',
          actingUserId: 'u-owner-oss',
          expiresAt: null,
          deletedAt: null,
        },
      ],
      grants: [
        grant({
          subjectKind: 'role_assignment',
          subjectId: 'u-owner',
          roleId: 'r-owner',
          organizationIds: [ORG_A, ORG_B],
          replacesGeneral: true,
        }),
        grant({
          subjectKind: 'role',
          subjectId: 'r-key-scoped',
          organizationIds: [ORG_A, ORG_B],
          replacesGeneral: true,
        }),
      ],
    }
    data.users.push(user('u-owner-oss', ORG_B))
    data.userRoles.push(assignment('ua-owner-oss', 'u-owner-oss', 'r-owner-oss'))
    const { service } = buildService(data)

    const eff1 = await service.resolveEffectiveOrganization({
      auth: { sub: 'api_key:key-owner-only-grants', tenantId: TENANT, orgId: ORG_A },
      tenantId: TENANT,
      requiredFeatures: ['customers.deals.view'],
      headerOrganizationId: ORG_B,
      cookieOrganizationId: null,
      method: 'GET',
    })
    expect(eff1?.allowedOrganizationIds).toEqual([ORG_A])
    expect(eff1?.outsideScope).toBe(true)

    const row1 = await service.resolveRowAccessScope('api_key:key-owner-only-grants', ['customers.deals.view'], { tenantId: TENANT })
    expect(row1.scope?.organizations).toEqual([ORG_A])

    const eff2 = await service.resolveEffectiveOrganization({
      auth: { sub: 'api_key:key-role-only-grants', tenantId: TENANT, orgId: ORG_B },
      tenantId: TENANT,
      requiredFeatures: ['customers.deals.view'],
      headerOrganizationId: ORG_A,
      cookieOrganizationId: null,
      method: 'GET',
    })
    expect(eff2?.allowedOrganizationIds).toEqual([ORG_B])
    expect(eff2?.outsideScope).toBe(true)

    const row2 = await service.resolveRowAccessScope('api_key:key-role-only-grants', ['customers.deals.view'], { tenantId: TENANT })
    expect(row2.scope?.organizations).toEqual([ORG_B])
  })

  it('m7: resolveFeatureOrganizationScope with empty features normalizes __all__ UserAcl and expands OSS child companies', async () => {
    const childOrg = '40000000-0000-4000-8000-000000000009'
    const data: Dataset = {
      users: [user('u-all', ORG_A), user('u-parent', ORG_A)],
      userAcls: [
        { user: 'u-all', tenantId: TENANT, featuresJson: ['customers.deals.view'], organizationsJson: ['__all__'], isSuperAdmin: false, deletedAt: null },
      ],
      userRoles: [assignment('ua-parent', 'u-parent', 'r-parent')],
      roleAcls: [roleAcl('r-parent', ['customers.deals.view'], [ORG_A])],
      organizations: [...organizations, { id: childOrg, tenant: TENANT, ancestorIds: [ORG_A], deletedAt: null }],
      apiKeys: [],
      grants: [],
    }
    const { service } = buildService(data)

    const allScope = await service.resolveFeatureOrganizationScope('u-all', [], { tenantId: TENANT })
    expect(allScope).toEqual({ subjectId: 'u-all', organizations: null })

    const parentScope = await service.resolveFeatureOrganizationScope('u-parent', [], { tenantId: TENANT })
    expect(parentScope.organizations).toEqual(expect.arrayContaining([ORG_A, childOrg]))
  })
})

describe('EnterpriseRbacService malformed principals and batched user checks', () => {
  function salesDataset(userCount: number): Dataset {
    const userIds = Array.from({ length: userCount }, (_, index) => `u-${index}`)
    return {
      users: userIds.map((id) => user(id, ORG_A)),
      userAcls: [],
      userRoles: userIds.map((id) => assignment(`ua-${id}`, id, 'r-sales')),
      roleAcls: [roleAcl('r-sales', ['customers.deals.view'], null)],
      organizations,
      apiKeys: [],
      grants: userIds
        .filter((_, index) => index % 2 === 0)
        .map((id) => grant({ subjectKind: 'role_assignment', subjectId: id, roleId: 'r-sales', organizationIds: [ORG_A], replacesGeneral: true })),
    }
  }

  function countingService(data: Dataset) {
    const { service, em } = buildService(data)
    let queries = 0
    const store = em as unknown as Record<'find' | 'findOne', (...args: unknown[]) => Promise<unknown>>
    for (const method of ['find', 'findOne'] as const) {
      const original = store[method]
      store[method] = (...args) => {
        queries += 1
        return original(...args)
      }
    }
    return { service, em, queries: () => queries }
  }

  it.each(['worker:job:1', 'api_key:key:extra'])('denies the synthetic subject %s without querying', async (subject) => {
    const { service, queries } = countingService(salesDataset(1))
    const input = { tenantId: TENANT }
    const access = await service.resolveFeatureOrganizationAccess(subject, ['customers.deals.view'], input)
    expect(access.unrestricted).toBe(false)
    expect(access.filterOrganizationIds(candidates)).toEqual([])
    await expect(service.resolveRowAccessScope(subject, ['customers.deals.view'], input))
      .resolves.toEqual({ subjectId: null, scope: { organizations: [], restrictions: {} } })
    await expect(service.resolveRecordAccessScope(subject, [], ['customers.deals.view'], input))
      .resolves.toEqual({ organizations: [], restrictions: {} })
    await expect(service.resolveRelationshipBroadScope(subject, 'customers.deals.view', input)).resolves.toMatchObject({ organizations: [] })
    await expect(service.resolveFeatureOrganizationScope(subject, ['customers.deals.view'], input)).resolves.toMatchObject({ organizations: [] })
    await expect(service.loadOrganizationAcls(subject, TENANT, null)).resolves.toEqual(new Map())
    expect(queries()).toBe(0)
  })

  it('checks many users with the same number of queries as two', async () => {
    const run = async (userCount: number) => {
      const data = salesDataset(userCount)
      const { service, em, queries } = countingService(data)
      const userIds = data.users.map((row) => row.id)
      const inB = await service.filterUsersByOrganizationFeatures(userIds, { tenantId: TENANT, organizationId: ORG_B }, ['customers.deals.view'])
      expect(inB).toEqual(userIds.filter((_, index) => index % 2 === 1))
      const acls = await service.loadAclsForUsersWithEntityManager(em, userIds, { tenantId: TENANT, organizationId: ORG_B })
      expect(acls.get('u-0')?.features).toEqual([])
      expect(acls.get('u-1')?.features).toEqual(['customers.deals.view'])
      return queries()
    }
    expect(await run(40)).toBe(await run(2))
  })
})
