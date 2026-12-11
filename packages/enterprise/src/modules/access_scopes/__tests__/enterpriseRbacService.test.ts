/** @jest-environment node */

import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createMemoryStrategy } from '@open-mercato/cache'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { AccessScopeGrant } from '../data/entities'
import { EnterpriseRbacService } from '../services/enterpriseRbacService'
import { isDefaultRbacService } from '../di'

const mockResolveFeatureCheckContext = jest.fn<(input: Record<string, unknown>) => Promise<unknown>>()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@open-mercato/core/modules/directory/utils/organizationScope')
  return {
    ...actual,
    resolveFeatureCheckContext: (input: Record<string, unknown>) => mockResolveFeatureCheckContext(input),
  }
})

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG_A = '20000000-0000-4000-8000-00000000000a'
const ORG_A_CHILD = '20000000-0000-4000-8000-00000000000b'
const ORG_B = '20000000-0000-4000-8000-00000000000c'
const ORG_C = '20000000-0000-4000-8000-00000000000d'
const ORG_HOME = '20000000-0000-4000-8000-00000000000e'

type UserRow = { id: string; tenantId: string; organizationId: string | null; deletedAt: null }
type UserAclRow = { user: string; tenantId: string; isSuperAdmin: boolean; featuresJson: string[]; organizationsJson: string[] | null; deletedAt: null }
type UserRoleRow = { id: string; user: string; role: { id: string; tenantId: string }; deletedAt: null }
type RoleAclRow = { role: { id: string }; tenantId: string; isSuperAdmin: boolean; featuresJson: string[]; organizationsJson: string[] | null; deletedAt: null }
type OrganizationRow = { id: string; tenant: string; ancestorIds: string[] }
type ApiKeyRow = { id: string; tenantId: string; organizationId: string | null; rolesJson: string[]; sessionUserId: string | null; expiresAt: null; deletedAt: null }
type GrantRow = {
  tenantId: string
  subjectKind: 'role_assignment' | 'role' | 'user'
  subjectId: string
  featurePatterns: string[] | null
  organizationIds: string[] | null
  includeDescendants: boolean
  replacesGeneral: boolean
  restrictions: Record<string, string[]>
  deletedAt: null
}

type Dataset = {
  users: UserRow[]
  userAcls: UserAclRow[]
  userRoles: UserRoleRow[]
  roleAcls: RoleAclRow[]
  organizations: OrganizationRow[]
  apiKeys: ApiKeyRow[]
  grants: GrantRow[]
}

type Where = Record<string, unknown>

function idOf(value: unknown): unknown {
  if (value && typeof value === 'object' && 'id' in (value as Where)) return (value as Where).id
  return value
}

function matchesValue(expected: unknown, actual: unknown): boolean {
  if (expected === undefined) return true
  if (expected && typeof expected === 'object' && '$in' in (expected as Where)) {
    return ((expected as { $in: unknown[] }).$in).includes(actual)
  }
  return expected === actual
}

function createEm(data: Dataset): EntityManager {
  const findOne = async (entity: unknown, where: Where) => {
    if (entity === User) {
      return data.users.find((row) => row.id === idOf(where.id) && matchesValue(where.tenantId, row.tenantId)) ?? null
    }
    if (entity === UserAcl) {
      return data.userAcls.find((row) => (
        row.user === idOf(where.user)
        && row.tenantId === where.tenantId
        && matchesValue(where.isSuperAdmin, row.isSuperAdmin)
      )) ?? null
    }
    if (entity === ApiKey) return data.apiKeys.find((row) => row.id === where.id) ?? null
    return null
  }
  const find = async (entity: unknown, where: Where) => {
    if (entity === UserRole) {
      const roleFilter = (where.role ?? {}) as Where
      return data.userRoles.filter((row) => (
        row.user === idOf(where.user)
        && matchesValue(roleFilter.tenantId, row.role.tenantId)
        && matchesValue(roleFilter.id, row.role.id)
      ))
    }
    if (entity === RoleAcl) {
      const roleFilter = (where.role ?? {}) as Where
      return data.roleAcls.filter((row) => (
        row.tenantId === where.tenantId
        && matchesValue(where.isSuperAdmin, row.isSuperAdmin)
        && matchesValue(roleFilter.$in ? roleFilter : undefined, row.role.id)
      ))
    }
    if (entity === Organization) {
      return data.organizations.filter((row) => row.tenant === where.tenant && matchesValue(where.id, row.id))
    }
    if (entity === AccessScopeGrant) {
      const alternatives = (where.$or ?? []) as Where[]
      return data.grants.filter((row) => (
        row.tenantId === where.tenantId
        && alternatives.some((alternative) => (
          alternative.subjectKind === row.subjectKind && matchesValue(alternative.subjectId, row.subjectId)
        ))
      ))
    }
    return []
  }
  const em: Record<string, unknown> = { findOne, find }
  em.fork = () => em
  return em as unknown as EntityManager
}

function createHierarchy(data: Dataset) {
  return {
    resolveAncestorIds: async ({ organizationId }: { tenantId: string; organizationId: string }) => (
      data.organizations.find((row) => row.id === organizationId)?.ancestorIds ?? null
    ),
  }
}

function user(id: string, organizationId: string | null = ORG_A): UserRow {
  return { id, tenantId: TENANT, organizationId, deletedAt: null }
}

function assignment(id: string, userId: string, roleId: string): UserRoleRow {
  return { id, user: userId, role: { id: roleId, tenantId: TENANT }, deletedAt: null }
}

function roleAcl(roleId: string, featuresJson: string[], organizationsJson: string[] | null, isSuperAdmin = false): RoleAclRow {
  return { role: { id: roleId }, tenantId: TENANT, isSuperAdmin, featuresJson, organizationsJson, deletedAt: null }
}

function grant(input: Partial<GrantRow> & Pick<GrantRow, 'subjectKind' | 'subjectId'>): GrantRow {
  return {
    tenantId: TENANT,
    featurePatterns: null,
    organizationIds: null,
    includeDescendants: false,
    replacesGeneral: false,
    restrictions: {},
    deletedAt: null,
    ...input,
  }
}

const organizations: OrganizationRow[] = [
  { id: ORG_A, tenant: TENANT, ancestorIds: [] },
  { id: ORG_A_CHILD, tenant: TENANT, ancestorIds: [ORG_A] },
  { id: ORG_B, tenant: TENANT, ancestorIds: [] },
  { id: ORG_C, tenant: TENANT, ancestorIds: [] },
  { id: ORG_HOME, tenant: TENANT, ancestorIds: [] },
]

function inertDataset(): Dataset {
  return {
    users: [
      user('u-global'), user('u-restricted'), user('u-two-roles'), user('u-acl'),
      user('u-super'), user('u-empty'), user('u-none'), user('u-other'),
    ],
    userAcls: [
      { user: 'u-acl', tenantId: TENANT, isSuperAdmin: false, featuresJson: ['sales.view'], organizationsJson: [ORG_B], deletedAt: null },
    ],
    userRoles: [
      assignment('ua-global', 'u-global', 'r-global'),
      assignment('ua-restricted', 'u-restricted', 'r-restricted'),
      assignment('ua-two-1', 'u-two-roles', 'r-sales-a'),
      assignment('ua-two-2', 'u-two-roles', 'r-catalog-b'),
      assignment('ua-super', 'u-super', 'r-super'),
      assignment('ua-empty', 'u-empty', 'r-empty'),
      assignment('ua-other', 'u-other', 'r-other'),
    ],
    roleAcls: [
      roleAcl('r-global', ['sales.*'], null),
      roleAcl('r-restricted', ['sales.view', 'catalog.*'], [ORG_A]),
      roleAcl('r-sales-a', ['sales.view'], [ORG_A]),
      roleAcl('r-catalog-b', ['catalog.view'], [ORG_B]),
      roleAcl('r-super', [], null, true),
      roleAcl('r-empty', ['sales.view'], []),
      roleAcl('r-other', ['sales.view'], [ORG_A]),
    ],
    organizations,
    apiKeys: [],
    grants: [grant({ subjectKind: 'user', subjectId: 'u-other', featurePatterns: ['sales.view'], organizationIds: [ORG_B] })],
  }
}

function transportDataset(): Dataset {
  return {
    users: [user('u-coord', ORG_HOME), user('u-catalog', ORG_A), user('u-key-owner', ORG_A)],
    userAcls: [],
    userRoles: [
      assignment('ua-coord', 'u-coord', 'r-transport'),
      assignment('ua-catalog', 'u-catalog', 'r-catalog'),
      assignment('ua-key-owner', 'u-key-owner', 'r-key'),
    ],
    roleAcls: [
      roleAcl('r-transport', ['transport.*', 'sales.view'], [ORG_HOME]),
      roleAcl('r-catalog', ['catalog.*'], [ORG_A]),
      roleAcl('r-key', ['transport.*'], null),
    ],
    organizations,
    apiKeys: [
      { id: 'key-coord', tenantId: TENANT, organizationId: null, rolesJson: ['r-key'], sessionUserId: 'u-key-owner', expiresAt: null, deletedAt: null },
    ],
    grants: [
      grant({ subjectKind: 'role_assignment', subjectId: 'ua-coord', featurePatterns: ['transport.*'], organizationIds: [ORG_A, ORG_B], replacesGeneral: true }),
      grant({ subjectKind: 'role_assignment', subjectId: 'ua-coord', featurePatterns: ['transport.tours.view'], organizationIds: [ORG_C], replacesGeneral: true }),
      grant({ subjectKind: 'role_assignment', subjectId: 'ua-coord' }),
      grant({ subjectKind: 'role', subjectId: 'r-catalog' }),
      grant({ subjectKind: 'role_assignment', subjectId: 'ua-key-owner', organizationIds: [ORG_A] }),
      grant({ subjectKind: 'role', subjectId: 'r-catalog', featurePatterns: ['catalog.products.view'], organizationIds: [ORG_B] }),
    ],
  }
}

const featureMatrix = [
  ['sales.view'],
  ['catalog.view'],
  ['catalog.products.edit'],
  ['sales.view', 'catalog.view'],
  ['inventory.edit'],
]
const organizationMatrix: (string | null)[] = [null, ORG_A, ORG_A_CHILD, ORG_B, ORG_C]
const userMatrix = ['u-global', 'u-restricted', 'u-two-roles', 'u-acl', 'u-super', 'u-empty', 'u-none', 'u-missing']
const candidates = organizations.map((row) => ({ id: row.id, ancestorIds: row.ancestorIds }))

describe('EnterpriseRbacService is inert without grants', () => {
  it.each([false, true])('matches the OSS RbacService on the matrix (cache enabled: %s)', async (withCache) => {
    const data = inertDataset()
    const oss = new RbacService(createEm(data), withCache ? createMemoryStrategy() : undefined, createHierarchy(data))
    const enterprise = new EnterpriseRbacService(createEm(data), withCache ? createMemoryStrategy() : undefined, createHierarchy(data))

    for (const userId of userMatrix) {
      for (const organizationId of organizationMatrix) {
        const scope = { tenantId: TENANT, organizationId }
        await expect(enterprise.loadAcl(userId, scope)).resolves.toEqual(await oss.loadAcl(userId, scope))
        await expect(enterprise.getGrantedFeatures(userId, scope)).resolves.toEqual(await oss.getGrantedFeatures(userId, scope))
        await expect(enterprise.getEffectiveFeatures(userId, scope)).resolves.toEqual(await oss.getEffectiveFeatures(userId, scope))
        for (const features of featureMatrix) {
          await expect(enterprise.userHasAllFeatures(userId, features, scope))
            .resolves.toBe(await oss.userHasAllFeatures(userId, features, scope))
        }
      }
      for (const features of featureMatrix) {
        const ossAccess = await oss.resolveFeatureOrganizationAccess(userId, features, { tenantId: TENANT })
        const enterpriseAccess = await enterprise.resolveFeatureOrganizationAccess(userId, features, { tenantId: TENANT })
        expect(enterpriseAccess.unrestricted).toBe(ossAccess.unrestricted)
        expect(enterpriseAccess.filterOrganizationIds(candidates)).toEqual(ossAccess.filterOrganizationIds(candidates))
      }
    }
  })

  it('returns the OSS cookie decision from resolveEffectiveOrganization', async () => {
    const data = inertDataset()
    const container = { resolve: jest.fn() } as unknown as AwilixContainer
    const service = new EnterpriseRbacService(createEm(data), undefined, createHierarchy(data), container)
    mockResolveFeatureCheckContext.mockResolvedValueOnce({
      organizationId: ORG_A,
      scope: { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: TENANT },
      allowedOrganizationIds: [ORG_A],
    })
    mockResolveFeatureCheckContext.mockResolvedValueOnce({
      organizationId: ORG_A,
      scope: { selectedId: null, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: TENANT },
      allowedOrganizationIds: [ORG_A],
    })
    const auth = { sub: 'u-restricted', tenantId: TENANT, orgId: ORG_A } as NonNullable<AuthContext>
    const input = {
      auth,
      tenantId: TENANT,
      cookieOrganizationId: ORG_A,
      headerOrganizationId: ORG_B,
      requiredFeatures: ['sales.view'],
      method: 'POST',
    }

    await expect(service.resolveEffectiveOrganization(input))
      .resolves.toEqual({ organizationId: ORG_A, allowedOrganizationIds: null, adjusted: false })
    await expect(service.resolveEffectiveOrganization({ ...input, cookieOrganizationId: null }))
      .resolves.toEqual({ organizationId: null, allowedOrganizationIds: [ORG_A], adjusted: false })
    const delegatedRbac = (mockResolveFeatureCheckContext.mock.calls[0][0].container as AwilixContainer).resolve('rbacService') as {
      resolveEffectiveOrganization?: unknown
    }
    expect(delegatedRbac.resolveEffectiveOrganization).toBeUndefined()
  })
})

describe('EnterpriseRbacService with grants', () => {
  let service: EnterpriseRbacService

  beforeEach(() => {
    const data = transportDataset()
    const container = { resolve: jest.fn() } as unknown as AwilixContainer
    service = new EnterpriseRbacService(createEm(data), createMemoryStrategy(), createHierarchy(data), container)
    mockResolveFeatureCheckContext.mockReset()
    mockResolveFeatureCheckContext.mockImplementation(async (input) => ({
      organizationId: input.selectedId ?? null,
      scope: { selectedId: input.selectedId ?? null, filterIds: null, allowedIds: null, tenantId: TENANT },
      allowedOrganizationIds: null,
    }))
  })

  const gate = (userId: string, features: string[], organizationId: string | null) => (
    service.userHasAllFeatures(userId, features, { tenantId: TENANT, organizationId })
  )

  it('resolves the transport coordinator per feature', async () => {
    await expect(gate('u-coord', ['transport.tours.edit'], ORG_A)).resolves.toBe(true)
    await expect(gate('u-coord', ['transport.tours.edit'], ORG_B)).resolves.toBe(true)
    await expect(gate('u-coord', ['transport.tours.edit'], ORG_C)).resolves.toBe(false)
    await expect(gate('u-coord', ['transport.tours.edit'], ORG_HOME)).resolves.toBe(false)
    await expect(gate('u-coord', ['transport.tours.view'], ORG_C)).resolves.toBe(true)
    await expect(gate('u-coord', ['transport.tours.view'], ORG_HOME)).resolves.toBe(false)
    await expect(gate('u-coord', ['sales.view'], ORG_HOME)).resolves.toBe(true)
    await expect(gate('u-coord', ['sales.view'], ORG_A)).resolves.toBe(false)

    const viewAccess = await service.resolveFeatureOrganizationAccess('u-coord', ['transport.tours.view'], { tenantId: TENANT })
    expect(viewAccess.unrestricted).toBe(false)
    expect(viewAccess.filterOrganizationIds(candidates).sort()).toEqual([ORG_A, ORG_B, ORG_C].sort())
    const editAccess = await service.resolveFeatureOrganizationAccess('u-coord', ['transport.tours.edit'], { tenantId: TENANT })
    expect(editAccess.filterOrganizationIds(candidates).sort()).toEqual([ORG_A, ORG_B].sort())

    const acl = await service.loadAcl('u-coord', { tenantId: TENANT, organizationId: ORG_C })
    expect(acl.features).toEqual(['transport.tours.view'])
    expect(acl.organizations?.sort()).toEqual([ORG_A, ORG_B, ORG_C, ORG_HOME].sort())
  })

  it('gives view-only reach in one company and edit reach in another', async () => {
    await expect(gate('u-catalog', ['catalog.products.edit'], ORG_A)).resolves.toBe(true)
    await expect(gate('u-catalog', ['catalog.products.edit'], ORG_A_CHILD)).resolves.toBe(true)
    await expect(gate('u-catalog', ['catalog.products.view'], ORG_B)).resolves.toBe(true)
    await expect(gate('u-catalog', ['catalog.products.edit'], ORG_B)).resolves.toBe(false)
  })

  it('clamps an API key to its owner resolution', async () => {
    await expect(gate('api_key:key-coord', ['transport.tours.edit'], ORG_A)).resolves.toBe(true)
    await expect(gate('api_key:key-coord', ['transport.tours.edit'], ORG_C)).resolves.toBe(false)
  })

  it('adjusts, accepts and rejects the effective organization per route features', async () => {
    const auth = { sub: 'u-coord', tenantId: TENANT, orgId: ORG_HOME } as NonNullable<AuthContext>
    const base = { auth, tenantId: TENANT, headerOrganizationId: null, requiredFeatures: ['transport.tours.edit'], method: 'POST' }

    await expect(service.resolveEffectiveOrganization({ ...base, cookieOrganizationId: ORG_HOME }))
      .resolves.toEqual({ organizationId: ORG_A, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: true })
    await expect(service.resolveEffectiveOrganization({ ...base, cookieOrganizationId: ORG_B }))
      .resolves.toEqual({ organizationId: ORG_B, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: false })
    await expect(service.resolveEffectiveOrganization({ ...base, cookieOrganizationId: '__all__' }))
      .resolves.toEqual({ organizationId: null, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: false })
    await expect(service.resolveEffectiveOrganization({ ...base, cookieOrganizationId: ORG_HOME, headerOrganizationId: ORG_B }))
      .resolves.toEqual({ organizationId: ORG_B, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: false })
    await expect(service.resolveEffectiveOrganization({ ...base, cookieOrganizationId: ORG_HOME, headerOrganizationId: ORG_C }))
      .resolves.toEqual({ organizationId: ORG_C, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: false, outsideScope: true })
    await expect(service.resolveEffectiveOrganization({ ...base, requiredFeatures: ['sales.view'], cookieOrganizationId: ORG_HOME }))
      .resolves.toEqual({ organizationId: ORG_HOME, allowedOrganizationIds: [ORG_HOME], adjusted: false })
  })
})

describe('access_scopes DI registration', () => {
  it('recognizes only the default RbacService class as the default registration', () => {
    const em = createEm(inertDataset())
    expect(isDefaultRbacService(new RbacService(em))).toBe(true)
    expect(isDefaultRbacService(new EnterpriseRbacService(em))).toBe(false)
    expect(isDefaultRbacService({})).toBe(false)
  })
})
