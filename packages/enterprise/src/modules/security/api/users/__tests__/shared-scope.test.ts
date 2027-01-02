import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  getSelectedOrganizationFromRequest,
  isSelectionRejectedByFeatureScope,
  resolveFeatureCheckContext,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import {
  assertActorCanAccessSecurityUserTarget,
  resolveActorAllowedOrganizationIds,
  resolveSecurityUsersContext,
  type SecurityUsersRequestContext,
} from '../_shared'

jest.mock('@open-mercato/core/modules/auth/lib/tenantAccess', () => ({
  enforceTenantSelection: jest.fn(async () => undefined),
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
const targetUserId = '88888888-8888-4888-8888-888888888888'

function buildContext(options: {
  featureOrganizations: string[] | null
  targetUser?: { id: string; tenantId: string | null; organizationId: string | null } | null
}) {
  const organizations = [
    { id: orgA, ancestorIds: [] },
    { id: orgB, ancestorIds: [] },
    { id: orgBChild, ancestorIds: [orgB] },
  ]
  const loadAcl = jest.fn(async () => ({
    isSuperAdmin: false,
    features: ['security.admin.manage'],
    // Combined ACL appears unrestricted due to a companion employee role.
    organizations: null,
  }))
  const resolveFeatureOrganizationAccess = jest.fn(async () => {
    if (options.featureOrganizations === null) {
      return {
        unrestricted: true,
        filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates.map((candidate) => candidate.id),
      }
    }
    const allowed = options.featureOrganizations
    return {
      unrestricted: false,
      filterOrganizationIds: (candidates: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
        candidates
          .filter((candidate) => [candidate.id, ...(candidate.ancestorIds ?? [])].some((id) => allowed.includes(id)))
          .map((candidate) => candidate.id),
    }
  })
  const em = {
    find: jest.fn(async (entity: unknown) => {
      if (entity === Organization) return organizations
      return []
    }),
    findOne: jest.fn(async (entity: unknown, where: { id?: string; tenant?: string }) => {
      if (entity === User) return options.targetUser === undefined ? null : options.targetUser
      if (entity === Organization) {
        if (where.tenant && where.tenant !== tenantId) return null
        return organizations.find((org) => org.id === where.id) ?? null
      }
      return null
    }),
  }
  const context = {
    auth: { sub: 'admin-1', tenantId, orgId: orgB },
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return { loadAcl, resolveFeatureOrganizationAccess }
        if (name === 'em') return em
        throw new Error(`Unexpected dependency: ${name}`)
      }),
    },
    commandContext: {},
    mfaAdminService: {},
  } as unknown as SecurityUsersRequestContext
  return { context, loadAcl, resolveFeatureOrganizationAccess, em }
}

describe('security users per-feature organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedResolveIsSuperAdmin.mockResolvedValue(false)
  })

  test('resolveActorAllowedOrganizationIds narrows to security.admin.manage organizations despite an unrestricted companion role', async () => {
    const { context, loadAcl, resolveFeatureOrganizationAccess } = buildContext({ featureOrganizations: [orgB] })

    const allowed = await resolveActorAllowedOrganizationIds(context, false)

    expect(allowed).toEqual([orgB, orgBChild])
    expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith('admin-1', ['security.admin.manage'], { tenantId })
    expect(loadAcl).not.toHaveBeenCalled()
  })

  test('resolveActorAllowedOrganizationIds returns null for unrestricted security.admin.manage or superadmin', async () => {
    const { context: unrestricted } = buildContext({ featureOrganizations: null })
    await expect(resolveActorAllowedOrganizationIds(unrestricted, false)).resolves.toBeNull()

    const { context: superAdminCtx, resolveFeatureOrganizationAccess } = buildContext({ featureOrganizations: [orgB] })
    await expect(resolveActorAllowedOrganizationIds(superAdminCtx, true)).resolves.toBeNull()
    expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  })

  test('assertActorCanAccessSecurityUserTarget rejects other-org and orgless users for an org-B-limited admin with an unrestricted role', async () => {
    const { context: orgATarget } = buildContext({
      featureOrganizations: [orgB],
      targetUser: { id: targetUserId, tenantId, organizationId: orgA },
    })
    await expect(assertActorCanAccessSecurityUserTarget(orgATarget, targetUserId))
      .rejects.toMatchObject({ status: 403 })

    const { context: orglessTarget } = buildContext({
      featureOrganizations: [orgB],
      targetUser: { id: targetUserId, tenantId, organizationId: null },
    })
    await expect(assertActorCanAccessSecurityUserTarget(orglessTarget, targetUserId))
      .rejects.toMatchObject({ status: 403 })
  })

  test('assertActorCanAccessSecurityUserTarget allows own-org, descendant-org, and unrestricted targets', async () => {
    const { context: ownOrg } = buildContext({
      featureOrganizations: [orgB],
      targetUser: { id: targetUserId, tenantId, organizationId: orgB },
    })
    await expect(assertActorCanAccessSecurityUserTarget(ownOrg, targetUserId)).resolves.toBeUndefined()

    const { context: descendantOrg } = buildContext({
      featureOrganizations: [orgB],
      targetUser: { id: targetUserId, tenantId, organizationId: orgBChild },
    })
    await expect(assertActorCanAccessSecurityUserTarget(descendantOrg, targetUserId)).resolves.toBeUndefined()

    const { context: unrestricted } = buildContext({
      featureOrganizations: null,
      targetUser: { id: targetUserId, tenantId, organizationId: orgA },
    })
    await expect(assertActorCanAccessSecurityUserTarget(unrestricted, targetUserId)).resolves.toBeUndefined()
  })
})

describe('resolveSecurityUsersContext organization scope', () => {
  const orgC = '99999999-9999-4999-8999-999999999999'

  beforeEach(() => {
    jest.clearAllMocks()
    mockedGetSelectedOrg.mockReturnValue(null)
    mockedIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockedCreateRequestContainer.mockResolvedValue({
      resolve: jest.fn((name: string) => {
        if (name === 'mfaAdminService') return { getUserMfaStatus: jest.fn() }
        throw new Error(`Unexpected dependency: ${name}`)
      }),
    } as never)
  })

  test('uses authorized selected organization B instead of unauthorized home organization A in context and commandContext', async () => {
    const auth = { sub: 'admin-1', tenantId, orgId: orgA }
    const scope = { selectedId: orgB, filterIds: [orgB, orgBChild], allowedIds: [orgB, orgBChild], tenantId }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveFeatureCheckContext.mockResolvedValue({
      organizationId: orgB,
      scope,
      allowedOrganizationIds: scope.allowedIds,
    })

    const req = new Request('https://example.test/api/security/users/mfa/compliance', { method: 'GET' })
    const result = await resolveSecurityUsersContext(req, { requiredFeatures: ['security.admin.manage'] })

    expect(result).not.toBeInstanceOf(NextResponse)
    const ctx = result as SecurityUsersRequestContext
    expect(mockedResolveFeatureCheckContext).toHaveBeenCalledWith({
      container: ctx.container,
      auth,
      request: req,
      requiredFeatures: ['security.admin.manage'],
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

    const req = new Request('https://example.test/api/security/users/mfa/compliance', { method: 'GET' })
    const ctx = await resolveSecurityUsersContext(req) as SecurityUsersRequestContext

    expect(ctx.organizationId).toBe(orgB)
    expect(ctx.commandContext.selectedOrganizationId).toBe(orgB)
    expect(ctx.commandContext.organizationIds).toEqual([orgB])
    expect(ctx.commandContext.auth?.orgId).toBe(orgB)
  })

  test('does not stamp home org A or an arbitrary org when multiple authorized orgs are in scope with no selection', async () => {
    const auth = { sub: 'admin-1', tenantId, orgId: orgA }
    const scope = { selectedId: null, filterIds: [orgB, orgC], allowedIds: [orgB, orgC], tenantId }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveFeatureCheckContext.mockResolvedValue({
      organizationId: orgB,
      scope,
      allowedOrganizationIds: scope.allowedIds,
    })

    const req = new Request('https://example.test/api/security/users/mfa/compliance', { method: 'GET' })
    const ctx = await resolveSecurityUsersContext(req) as SecurityUsersRequestContext

    expect(ctx.organizationId).toBe(orgB)
    expect(ctx.commandContext.selectedOrganizationId).toBeNull()
    expect(ctx.commandContext.organizationIds).toEqual([orgB, orgC])
    expect(ctx.commandContext.auth?.orgId).toBeNull()
  })

  test('preserves tenant-wide null selection for superadmin or All Organizations scope', async () => {
    const auth = { sub: 'superadmin-1', tenantId, orgId: orgA, isSuperAdmin: true }
    const scope = { selectedId: null, filterIds: null, allowedIds: null, tenantId }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveOrgScope.mockResolvedValue(scope)

    const req = new Request('https://example.test/api/security/users/mfa/compliance', { method: 'GET' })
    const ctx = await resolveSecurityUsersContext(req) as SecurityUsersRequestContext

    expect(ctx.organizationId).toBeNull()
    expect(ctx.commandContext.selectedOrganizationId).toBeNull()
    expect(ctx.commandContext.organizationIds).toBeNull()
    expect(ctx.commandContext.auth?.orgId).toBeNull()
  })

  test('fails closed with 422 and clears cookie on GET when selected organization is unauthorized', async () => {
    const auth = { sub: 'admin-1', tenantId, orgId: orgA }
    mockedGetAuthFromRequest.mockResolvedValue(auth as never)
    mockedResolveFeatureCheckContext.mockResolvedValue({
      organizationId: orgB,
      scope: { selectedId: null, filterIds: [orgB], allowedIds: [orgB], tenantId, selectionRejected: true },
      allowedOrganizationIds: [orgB],
    })

    const req = new Request('https://example.test/api/security/users/mfa/compliance', { method: 'GET' })
    const result = await resolveSecurityUsersContext(req)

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

    const req = new Request(`https://example.test/api/security/users/${targetUserId}/mfa/reset`, { method: 'POST' })
    const result = await resolveSecurityUsersContext(req)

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

    const req = new Request('https://example.test/api/security/users/mfa/compliance', { method: 'GET' })
    const result = await resolveSecurityUsersContext(req)

    expect(result).toBeInstanceOf(NextResponse)
    expect((result as NextResponse).status).toBe(403)
  })
})
