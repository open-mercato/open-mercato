import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import {
  getSelectedOrganizationFromRequest,
  isSelectionRejectedByFeatureScope,
  resolveFeatureCheckContext,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { enforceTenantSelection, resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EnforcementAudience, EnforcementScope, type MfaEnforcementPolicy } from '../../../data/entities'
import { resolveEnforcementAudienceAccess } from '../_access'
import {
  assertActorOwnsEnforcementScope,
  attachPolicyScopeNames,
  resolveActorContext,
  resolveEnforcementContext,
  type EnforcementRequestContext,
} from '../_shared'

jest.mock('@open-mercato/shared/lib/encryption/find', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/encryption/find')
  return {
    ...actual,
    findWithDecryption: jest.fn((em: EntityManager, entity: unknown, where: unknown, options: unknown) =>
      em.find(entity as never, where as never, options as never)),
  }
})

jest.mock('@open-mercato/core/modules/auth/lib/tenantAccess', () => ({
  enforceTenantSelection: jest.fn(async (_ctx: unknown, requested?: string | null) => requested ?? null),
  resolveIsSuperAdmin: jest.fn(async () => false),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  getSelectedOrganizationFromRequest: jest.fn(() => null),
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
  resolveFeatureCheckContext: jest.fn(),
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
  isSuperAdminAuth: (auth: { isSuperAdmin?: boolean } | null | undefined) => auth?.isSuperAdmin === true,
}))

const mockedResolveIsSuperAdmin = resolveIsSuperAdmin as jest.MockedFunction<typeof resolveIsSuperAdmin>
const mockedEnforceTenantSelection = enforceTenantSelection as jest.MockedFunction<typeof enforceTenantSelection>
const mockedGetAuthFromRequest = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const mockedCreateRequestContainer = createRequestContainer as jest.MockedFunction<typeof createRequestContainer>
const mockedGetSelectedOrg = getSelectedOrganizationFromRequest as jest.MockedFunction<
  typeof getSelectedOrganizationFromRequest
>
const mockedIsSelectionRejectedByFeatureScope = isSelectionRejectedByFeatureScope as jest.MockedFunction<
  typeof isSelectionRejectedByFeatureScope
>
const mockedResolveFeatureCheckContext = resolveFeatureCheckContext as jest.MockedFunction<
  typeof resolveFeatureCheckContext
>
const mockedResolveOrgScope = resolveOrganizationScopeForRequest as jest.MockedFunction<
  typeof resolveOrganizationScopeForRequest
>

const tenantId = '33333333-3333-4333-8333-333333333333'
const orgA = '55555555-5555-4555-8555-555555555555'
const orgB = '66666666-6666-4666-8666-666666666666'
const orgBChild = '77777777-7777-4777-8777-777777777777'

type FeatureGrantMap = Record<string, string[] | null>

function buildContext(
  featureGrants: FeatureGrantMap,
  options: {
    combinedAclOrganizations?: string[] | null
    organizations?: Array<{ id: string; ancestorIds?: string[] }>
  } = {},
) {
  const organizations = options.organizations ?? [
    { id: orgA, ancestorIds: [] },
    { id: orgB, ancestorIds: [] },
    { id: orgBChild, ancestorIds: [orgB] },
  ]
  const loadAcl = jest.fn(async () => ({
    isSuperAdmin: false,
    features: Object.keys(featureGrants),
    // Simulate an unrestricted companion role (e.g. employee) that makes combined acl.organizations null.
    organizations: options.combinedAclOrganizations === undefined ? null : options.combinedAclOrganizations,
  }))
  const resolveFeatureOrganizationAccess = jest.fn(
    async (_userId: string, required: readonly string[]) => {
      const feature = required[0]
      if (!feature || !(feature in featureGrants)) {
        return { unrestricted: false, filterOrganizationIds: () => [] }
      }
      const allowed = featureGrants[feature]
      if (allowed === null) {
        return {
          unrestricted: true,
          filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates.map((candidate) => candidate.id),
        }
      }
      return {
        unrestricted: false,
        filterOrganizationIds: (candidates: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
          candidates
            .filter((candidate) => [candidate.id, ...(candidate.ancestorIds ?? [])].some((id) => allowed.includes(id)))
            .map((candidate) => candidate.id),
      }
    },
  )
  const em = {
    find: jest.fn(async () => organizations),
    findOne: jest.fn(async (_entity: unknown, where: { id?: string; tenant?: string }) => {
      if (where.tenant && where.tenant !== tenantId) return null
      return organizations.find((org) => org.id === where.id) ?? null
    }),
  }
  const context = {
    auth: { sub: 'admin-1', tenantId, orgId: orgB },
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return { loadAcl, resolveFeatureOrganizationAccess }
        if (name === 'em') return em
        const err = new Error(`Could not resolve '${name}'.`)
        err.name = 'AwilixResolutionError'
        throw err
      }),
    },
    commandContext: {},
    enforcementService: {},
  } as unknown as EnforcementRequestContext
  return { context, loadAcl, resolveFeatureOrganizationAccess, em }
}

describe('assertActorOwnsEnforcementScope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedResolveIsSuperAdmin.mockResolvedValue(false)
    mockedEnforceTenantSelection.mockImplementation(async (_ctx, requested) =>
      typeof requested === 'string' ? requested : tenantId)
  })

  test('denies tenant-wide policy when security.admin.manage is restricted to orgB even if combined ACL is unrestricted', async () => {
    const { context, loadAcl, resolveFeatureOrganizationAccess } = buildContext(
      { 'security.admin.manage': [orgB] },
      { combinedAclOrganizations: null },
    )

    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.TENANT, tenantId))
      .rejects.toMatchObject({ status: 403 })
    expect(mockedEnforceTenantSelection).toHaveBeenCalledWith(expect.anything(), tenantId)
    expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith('admin-1', ['security.admin.manage'], { tenantId })
    expect(loadAcl).not.toHaveBeenCalled()
  })

  test('allows tenant-wide policy for an unrestricted security.admin.manage role', async () => {
    const { context } = buildContext({ 'security.admin.manage': null })

    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.TENANT, tenantId)).resolves.toBeUndefined()
  })

  test('allows superadmin to write a tenant-wide policy without a feature-organization lookup', async () => {
    mockedResolveIsSuperAdmin.mockResolvedValue(true)
    const { context, resolveFeatureOrganizationAccess } = buildContext({ 'security.admin.manage': [orgB] })

    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.TENANT, tenantId)).resolves.toBeUndefined()
    expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  })

  test('restricts organization-scoped backoffice enforcement to organizations where security.admin.manage is granted', async () => {
    const { context } = buildContext(
      { 'security.admin.manage': [orgB] },
      { combinedAclOrganizations: null },
    )

    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.ORGANISATION, `${tenantId}:${orgB}`))
      .resolves.toBeUndefined()
    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.ORGANISATION, `${tenantId}:${orgBChild}`))
      .resolves.toBeUndefined()
    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.ORGANISATION, `${tenantId}:${orgA}`))
      .rejects.toMatchObject({ status: 403 })
  })

  test('enforces per-feature organization access for portal enforcement policies', async () => {
    const { context: restrictedPortal } = buildContext(
      { 'security.portal_mfa.manage': [orgB] },
      { combinedAclOrganizations: null },
    )

    await expect(
      assertActorOwnsEnforcementScope(restrictedPortal, EnforcementScope.TENANT, tenantId, EnforcementAudience.PORTAL),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      assertActorOwnsEnforcementScope(restrictedPortal, EnforcementScope.ORGANISATION, `${tenantId}:${orgA}`, EnforcementAudience.PORTAL),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      assertActorOwnsEnforcementScope(restrictedPortal, EnforcementScope.ORGANISATION, `${tenantId}:${orgB}`, EnforcementAudience.PORTAL),
    ).resolves.toBeUndefined()

    const { context: unrestrictedPortal } = buildContext({ 'security.portal_mfa.manage': null })
    await expect(
      assertActorOwnsEnforcementScope(unrestrictedPortal, EnforcementScope.TENANT, tenantId, EnforcementAudience.PORTAL),
    ).resolves.toBeUndefined()
    await expect(
      assertActorOwnsEnforcementScope(unrestrictedPortal, EnforcementScope.TENANT, tenantId, EnforcementAudience.BACKOFFICE),
    ).rejects.toMatchObject({ status: 403 })
  })

  test('resolveEnforcementAudienceAccess grants access when feature is held in a non-home organization', async () => {
    const { context } = buildContext({ 'security.admin.manage': [orgB] })
    context.auth.orgId = orgA

    await expect(resolveEnforcementAudienceAccess(context)).resolves.toEqual({
      backoffice: true,
      portal: true,
    })

    const { context: portalOnly } = buildContext({ 'security.portal_mfa.manage': [orgB] })
    portalOnly.auth.orgId = orgA

    await expect(resolveEnforcementAudienceAccess(portalOnly)).resolves.toEqual({
      backoffice: false,
      portal: true,
    })

    const { context: noFeature } = buildContext({})
    await expect(resolveEnforcementAudienceAccess(noFeature)).resolves.toEqual({
      backoffice: false,
      portal: false,
    })
  })

  test('resolveEnforcementAudienceAccess scopes split-audience access to the selected organization when selectedId is set', async () => {
    const { context } = buildContext({
      'security.portal_mfa.manage': [orgA],
      'security.admin.manage': [orgB],
    })
    context.organizationScope = { selectedId: orgA, filterIds: [orgA], allowedIds: [orgA, orgB], tenantId }

    await expect(resolveEnforcementAudienceAccess(context)).resolves.toEqual({
      backoffice: false,
      portal: true,
    })

    context.organizationScope = { selectedId: orgB, filterIds: [orgB], allowedIds: [orgA, orgB], tenantId }
    await expect(resolveEnforcementAudienceAccess(context)).resolves.toEqual({
      backoffice: true,
      portal: true,
    })

    context.organizationScope = { selectedId: null, filterIds: [orgA, orgB], allowedIds: [orgA, orgB], tenantId }
    await expect(resolveEnforcementAudienceAccess(context)).resolves.toEqual({
      backoffice: true,
      portal: true,
    })

    // Narrowed filterIds with selectedId: null restricts audience checks to filterIds only.
    context.organizationScope = { selectedId: null, filterIds: [orgA], allowedIds: [orgA], tenantId }
    await expect(resolveEnforcementAudienceAccess(context)).resolves.toEqual({
      backoffice: false,
      portal: true,
    })

    context.organizationScope = { selectedId: null, filterIds: [], allowedIds: [], tenantId }
    await expect(resolveEnforcementAudienceAccess(context)).resolves.toEqual({
      backoffice: false,
      portal: false,
    })

    // Child organization inherits parent orgB security.admin.manage grant.
    context.organizationScope = { selectedId: orgBChild, filterIds: [orgBChild], allowedIds: [orgA, orgB, orgBChild], tenantId }
    await expect(resolveEnforcementAudienceAccess(context)).resolves.toEqual({
      backoffice: true,
      portal: true,
    })
  })

  test('resolveEnforcementAudienceAccess fallback avoids raw auth.orgId when organizationScope is present', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    const context = {
      auth: { sub: 'admin-1', tenantId, orgId: orgA },
      organizationScope: { selectedId: null, filterIds: null },
      container: {
        resolve: jest.fn((name: string) => {
          if (name === 'rbacService') return { userHasAllFeatures }
          throw new Error(`Unexpected dependency: ${name}`)
        }),
      },
    }

    await expect(resolveEnforcementAudienceAccess(context)).resolves.toEqual({
      backoffice: true,
      portal: true,
    })
    expect(userHasAllFeatures).toHaveBeenCalledWith('admin-1', ['security.admin.manage'], {
      tenantId,
      organizationId: null,
    })
  })
})

describe('resolveActorContext', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedResolveIsSuperAdmin.mockResolvedValue(false)
  })

  test('resolves per-audience organization restrictions when includeOrganizationScope is enabled', async () => {
    const { context } = buildContext(
      {
        'security.admin.manage': [orgB],
        'security.portal_mfa.manage': [orgA],
      },
      { combinedAclOrganizations: null },
    )

    await expect(resolveActorContext(context, { includeOrganizationScope: true })).resolves.toEqual({
      tenantId,
      isSuperAdmin: false,
      allowedOrganizationIdsByAudience: {
        [EnforcementAudience.BACKOFFICE]: [orgB, orgBChild],
        [EnforcementAudience.PORTAL]: [orgB, orgBChild, orgA],
      },
    })
  })

  test('resolves only the requested audience when audience is provided', async () => {
    const { context, resolveFeatureOrganizationAccess } = buildContext(
      { 'security.portal_mfa.manage': [orgB] },
      { combinedAclOrganizations: null },
    )

    await expect(
      resolveActorContext(context, { includeOrganizationScope: true, audience: EnforcementAudience.PORTAL }),
    ).resolves.toEqual({
      tenantId,
      isSuperAdmin: false,
      allowedOrganizationIdsByAudience: {
        [EnforcementAudience.PORTAL]: [orgB, orgBChild],
      },
    })
    expect(resolveFeatureOrganizationAccess).toHaveBeenCalledTimes(2)
  })

  test('returns null allowedOrganizationIds per audience for unrestricted security admins', async () => {
    const { context } = buildContext({ 'security.admin.manage': null })

    await expect(resolveActorContext(context, { includeOrganizationScope: true })).resolves.toEqual({
      tenantId,
      isSuperAdmin: false,
      allowedOrganizationIdsByAudience: {
        [EnforcementAudience.BACKOFFICE]: null,
        [EnforcementAudience.PORTAL]: null,
      },
    })
  })

  test('skips organization lookup for superadmins and when includeOrganizationScope is omitted', async () => {
    const { context, resolveFeatureOrganizationAccess } = buildContext({ 'security.admin.manage': [orgB] })

    await expect(resolveActorContext(context)).resolves.toEqual({
      tenantId,
      isSuperAdmin: false,
    })
    expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()

    mockedResolveIsSuperAdmin.mockResolvedValueOnce(true)
    await expect(resolveActorContext(context, { includeOrganizationScope: true })).resolves.toEqual({
      tenantId,
      isSuperAdmin: true,
    })
    expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  })
})

describe('attachPolicyScopeNames', () => {
  const foreignTenantId = '88888888-8888-4888-8888-888888888888'
  const foreignOrgId = '99999999-9999-4999-8999-999999999999'
  const deletedTenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const orgOfDeletedTenantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const now = new Date('2026-01-01T00:00:00.000Z')

  function makePolicy(overrides: Partial<MfaEnforcementPolicy>): MfaEnforcementPolicy {
    return {
      id: '11111111-1111-4111-8111-111111111111',
      audience: EnforcementAudience.BACKOFFICE,
      scope: EnforcementScope.ORGANISATION,
      tenantId,
      organizationId: orgA,
      isEnforced: true,
      allowedMethods: null,
      enforcementDeadline: null,
      enforcedBy: 'admin-1',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      ...overrides,
    } as MfaEnforcementPolicy
  }

  test('uses findWithDecryption with exact tenant-org pairs and does not leak foreign or deleted-tenant organization names', async () => {
    const tenantsDb = [
      { id: tenantId, name: 'Tenant One', deletedAt: null },
      { id: foreignTenantId, name: 'Tenant Two', deletedAt: null },
      { id: deletedTenantId, name: 'Deleted Tenant', deletedAt: now },
    ]
    const orgsDb = [
      { id: orgA, name: 'Own Org A', tenant: { id: tenantId }, deletedAt: null },
      { id: foreignOrgId, name: 'Secret Foreign Org', tenant: { id: foreignTenantId }, deletedAt: null },
      { id: orgOfDeletedTenantId, name: 'Deleted Tenant Org', tenant: { id: deletedTenantId }, deletedAt: null },
    ]
    const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Tenant) {
        const ids = (where.id as { $in?: string[] } | undefined)?.$in ?? []
        return tenantsDb.filter((tenant) => ids.includes(tenant.id) && tenant.deletedAt === where.deletedAt)
      }
      if (entity === Organization) {
        const pairs = (where.$or as Array<{ id: string; tenant: { id: string; deletedAt: null } }> | undefined) ?? []
        return orgsDb.filter((org) => {
          if (org.deletedAt !== where.deletedAt) return false
          const parentTenant = tenantsDb.find((tenant) => tenant.id === org.tenant.id)
          return pairs.some((pair) => (
            pair.id === org.id
            && pair.tenant.id === org.tenant.id
            && (parentTenant?.deletedAt ?? null) === pair.tenant.deletedAt
          ))
        })
      }
      return []
    })
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return { find }
        throw new Error(`Unexpected dependency: ${name}`)
      },
    } as unknown as EnforcementRequestContext['container']

    const singleTenant = await attachPolicyScopeNames(container, [
      makePolicy({ id: '11111111-1111-4111-8111-111111111111', tenantId, organizationId: orgA }),
      makePolicy({ id: '11111111-1111-4111-8111-111111111112', tenantId, organizationId: foreignOrgId }),
    ])

    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      Organization,
      {
        deletedAt: null,
        $or: [
          { id: orgA, tenant: { id: tenantId, deletedAt: null } },
          { id: foreignOrgId, tenant: { id: tenantId, deletedAt: null } },
        ],
      },
      undefined,
      { tenantId, organizationId: null },
    )
    expect(singleTenant[0]).toMatchObject({ tenantName: 'Tenant One', organizationName: 'Own Org A' })
    expect(singleTenant[1]).toMatchObject({ tenantName: 'Tenant One', organizationName: foreignOrgId })

    const multiTenant = await attachPolicyScopeNames(container, [
      makePolicy({ id: '11111111-1111-4111-8111-111111111112', tenantId, organizationId: foreignOrgId }),
      makePolicy({ id: '11111111-1111-4111-8111-111111111113', tenantId: foreignTenantId, organizationId: foreignOrgId }),
      makePolicy({ id: '11111111-1111-4111-8111-111111111114', tenantId: deletedTenantId, organizationId: orgOfDeletedTenantId }),
      makePolicy({ id: '11111111-1111-4111-8111-111111111115', tenantId: null, organizationId: foreignOrgId }),
    ])
    expect(multiTenant[0]).toMatchObject({ tenantName: 'Tenant One', organizationName: foreignOrgId })
    expect(multiTenant[1]).toMatchObject({ tenantName: 'Tenant Two', organizationName: 'Secret Foreign Org' })
    expect(multiTenant[2]).toMatchObject({ tenantName: deletedTenantId, organizationName: orgOfDeletedTenantId })
    expect(multiTenant[3]).toMatchObject({ tenantName: null, organizationName: foreignOrgId })
  })
})

describe('resolveEnforcementContext organization scope', () => {
  const orgC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

  beforeEach(() => {
    jest.clearAllMocks()
    mockedGetSelectedOrg.mockReturnValue(null)
    mockedIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockedCreateRequestContainer.mockResolvedValue({
      resolve: jest.fn((name: string) => {
        if (name === 'mfaEnforcementService') return { listPolicies: jest.fn() }
        throw new Error(`Unexpected dependency: ${name}`)
      }),
    } as never)
  })

  test('uses authorized selected organization B instead of unauthorized home organization A in commandContext', async () => {
    const auth = { sub: 'admin-1', tenantId, orgId: orgA }
    const scope = { selectedId: orgB, filterIds: [orgB, orgBChild], allowedIds: [orgB, orgBChild], tenantId }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveFeatureCheckContext.mockResolvedValue({
      organizationId: orgB,
      scope,
      allowedOrganizationIds: scope.allowedIds,
    })

    const req = new Request('https://example.test/api/security/enforcement', { method: 'POST' })
    const result = await resolveEnforcementContext(req)

    expect(result).not.toBeInstanceOf(NextResponse)
    const ctx = result as EnforcementRequestContext
    expect(mockedResolveFeatureCheckContext).toHaveBeenCalledWith({
      container: ctx.container,
      auth,
      request: req,
      requiredFeatures: ['security.admin.manage'],
      legacyFeatureSets: [['security.portal_mfa.manage']],
    })
    expect(ctx.organizationId).toBe(orgB)
    expect(ctx.organizationScope).toEqual(scope)
    expect(ctx.auth.orgId).toBe(orgB)
    expect(ctx.commandContext).toMatchObject({
      organizationScope: scope,
      selectedOrganizationId: orgB,
      organizationIds: [orgB, orgBChild],
      request: req,
    })
    expect(ctx.commandContext.auth?.orgId).toBe(orgB)
  })

  test('uses sole authorized organization B when no org cookie is selected rather than unauthorized home org A', async () => {
    const auth = { sub: 'admin-1', tenantId, orgId: orgA }
    const scope = { selectedId: null, filterIds: [orgB], allowedIds: [orgB], tenantId }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveFeatureCheckContext.mockResolvedValue({
      organizationId: orgB,
      scope,
      allowedOrganizationIds: scope.allowedIds,
    })

    const req = new Request('https://example.test/api/security/enforcement', { method: 'GET' })
    const ctx = await resolveEnforcementContext(req) as EnforcementRequestContext

    expect(ctx.organizationId).toBe(orgB)
    expect(ctx.commandContext.selectedOrganizationId).toBe(orgB)
    expect(ctx.commandContext.organizationIds).toEqual([orgB])
    expect(ctx.commandContext.auth?.orgId).toBe(orgB)
  })

  test('does not stamp home org A when multiple authorized organizations are in scope without a selection', async () => {
    const auth = { sub: 'admin-1', tenantId, orgId: orgA }
    const scope = { selectedId: null, filterIds: [orgB, orgC], allowedIds: [orgB, orgC], tenantId }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveFeatureCheckContext.mockResolvedValue({
      organizationId: orgB,
      scope,
      allowedOrganizationIds: scope.allowedIds,
    })

    const req = new Request('https://example.test/api/security/enforcement', { method: 'DELETE' })
    const ctx = await resolveEnforcementContext(req) as EnforcementRequestContext

    expect(ctx.organizationId).toBe(orgB)
    expect(ctx.commandContext.selectedOrganizationId).toBeNull()
    expect(ctx.commandContext.organizationIds).toEqual([orgB, orgC])
    expect(ctx.commandContext.auth?.orgId).toBeNull()
  })

  test('preserves tenant-wide null scope for superadmin or All Organizations selection', async () => {
    const auth = { sub: 'superadmin-1', tenantId, orgId: orgA, isSuperAdmin: true }
    const scope = { selectedId: null, filterIds: null, allowedIds: null, tenantId }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveOrgScope.mockResolvedValue(scope)

    const req = new Request('https://example.test/api/security/enforcement', { method: 'GET' })
    const ctx = await resolveEnforcementContext(req) as EnforcementRequestContext

    expect(ctx.organizationId).toBeNull()
    expect(ctx.commandContext.selectedOrganizationId).toBeNull()
    expect(ctx.commandContext.organizationIds).toBeNull()
    expect(ctx.commandContext.auth?.orgId).toBeNull()
  })

  test('rejects mixed-role explicit unauthorized org selection with 403 while narrowing implicit no-cookie home org to granted org B', async () => {
    const auth = { sub: 'mixed-1', tenantId, orgId: orgA }
    const featureRejectedScope = { selectedId: null, filterIds: [], allowedIds: [orgB], tenantId, selectionRejected: true }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveFeatureCheckContext.mockResolvedValue({
      organizationId: orgA,
      scope: featureRejectedScope,
      allowedOrganizationIds: [orgB],
    })
    mockedIsSelectionRejectedByFeatureScope.mockReturnValue(true)

    mockedGetSelectedOrg.mockReturnValueOnce(orgA)
    const explicitDenied = await resolveEnforcementContext(
      new Request('https://example.test/api/security/enforcement', { method: 'POST' }),
    )
    expect(explicitDenied).toBeInstanceOf(NextResponse)
    expect((explicitDenied as NextResponse).status).toBe(403)

    mockedGetSelectedOrg.mockReturnValueOnce(null)
    const implicitNarrowed = await resolveEnforcementContext(
      new Request('https://example.test/api/security/enforcement', { method: 'DELETE' }),
    ) as EnforcementRequestContext
    expect(implicitNarrowed.organizationId).toBe(orgB)
    expect(implicitNarrowed.commandContext.selectedOrganizationId).toBe(orgB)
    expect(implicitNarrowed.commandContext.organizationIds).toEqual([orgB])
    expect(implicitNarrowed.commandContext.auth?.orgId).toBe(orgB)
  })

  test('fails closed with 422 and clears cookie on GET when selected organization is rejected', async () => {
    const auth = { sub: 'admin-1', tenantId, orgId: orgA }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveFeatureCheckContext.mockResolvedValue({
      organizationId: orgB,
      scope: { selectedId: null, filterIds: [orgB], allowedIds: [orgB], tenantId, selectionRejected: true },
      allowedOrganizationIds: [orgB],
    })

    const req = new Request('https://example.test/api/security/enforcement', { method: 'GET' })
    const result = await resolveEnforcementContext(req)

    expect(result).toBeInstanceOf(NextResponse)
    const response = result as NextResponse
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
  })

  test('fails closed with 422 without clearing cookie on POST when organizationScope marks selectionRejected', async () => {
    const auth = { sub: 'superadmin-1', tenantId, orgId: orgA, isSuperAdmin: true }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: null,
      tenantId,
      selectionRejected: true,
    })

    const req = new Request('https://example.test/api/security/enforcement', { method: 'POST' })
    const result = await resolveEnforcementContext(req)

    expect(result).toBeInstanceOf(NextResponse)
    const response = result as NextResponse
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  test('fails closed with 403 when organization scope is explicitly empty', async () => {
    const auth = { sub: 'admin-1', tenantId, orgId: orgA }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveFeatureCheckContext.mockResolvedValue({
      organizationId: null,
      scope: { selectedId: null, filterIds: [], allowedIds: [], tenantId },
      allowedOrganizationIds: [],
    })

    const req = new Request('https://example.test/api/security/enforcement', { method: 'GET' })
    const result = await resolveEnforcementContext(req)

    expect(result).toBeInstanceOf(NextResponse)
    expect((result as NextResponse).status).toBe(403)
  })
})
