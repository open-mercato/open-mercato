import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  resolveAuthorizedSingleOrgScope,
  resolveCrudWriteOrganizationScope,
} from '../lib/authorizedOrgScope'
import {
  buildCommandContext,
  handleElevenLabsRouteError,
  resolveElevenLabsRouteContext,
} from '../lib/route-context'
import { buildBindingCommandWhere, ensureBindingCommandScope } from '../commands/scope'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn((_scope?: unknown) => false)
const mockIsEnterpriseEnabled = jest.fn(() => true)
const mockIsIntegrationEnabled = jest.fn(async () => true)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../lib/enterprise', () => ({
  isElevenLabsEnterpriseEnabled: () => mockIsEnterpriseEnabled(),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_C = '44444444-4444-4444-8444-444444444444'

const translate = (_key: string, fallback: string) => fallback

function makeContainer(): AwilixContainer {
  const services: Record<string, unknown> = {
    integrationStateService: { isEnabled: mockIsIntegrationEnabled },
    em: {},
    integrationCredentialsService: {},
    elevenLabsClientFactory: jest.fn(),
  }
  return {
    resolve: (name: string) => services[name],
  } as unknown as AwilixContainer
}

function makeRequest(method: string, cookie?: string): Request {
  const headers = new Headers()
  if (cookie) headers.set('cookie', cookie)
  return new Request('https://om.example.com/api/elevenlabs/bindings', { method, headers })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockIsEnterpriseEnabled.mockReturnValue(true)
  mockIsIntegrationEnabled.mockResolvedValue(true)
  mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  mockCreateRequestContainer.mockResolvedValue(makeContainer())
})

describe('resolveElevenLabsRouteContext — authorized organization scope', () => {
  it('returns 401 when auth is missing or has no sub', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)
    const missing = await resolveElevenLabsRouteContext(makeRequest('GET'))
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.response.status).toBe(401)

    mockGetAuthFromRequest.mockResolvedValueOnce({ sub: '', tenantId: TENANT_A, orgId: ORG_A })
    const blankSub = await resolveElevenLabsRouteContext(makeRequest('GET'))
    expect(blankSub.ok).toBe(false)
    if (!blankSub.ok) expect(blankSub.response.status).toBe(401)
  })

  it('uses the authorized selected organization (orgB) instead of raw home auth.orgId (orgA)', async () => {
    const auth: NonNullable<AuthContext> = {
      sub: 'user-1',
      tenantId: TENANT_A,
      orgId: ORG_A,
      roles: ['voice-org-b'],
    }
    const scope: OrganizationScope = {
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
    }
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockResolveOrganizationScopeForRequest.mockResolvedValue(scope)

    const req = makeRequest('GET', `om_selected_org=${ORG_B}`)
    const result = await resolveElevenLabsRouteContext(req)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.ctx.scope).toEqual({ tenantId: TENANT_A, organizationId: ORG_B })
    expect(result.ctx.auth.orgId).toBe(ORG_B)
    expect(result.ctx.auth.tenantId).toBe(TENANT_A)
    expect(result.ctx.organizationScope).toBe(scope)
    expect(result.ctx.organizationIds).toEqual([ORG_B])
    expect(mockIsIntegrationEnabled).toHaveBeenCalledWith('elevenlabs', {
      tenantId: TENANT_A,
      organizationId: ORG_B,
    })

    const cmdCtx = buildCommandContext(result.ctx, req)
    expect(cmdCtx.auth?.orgId).toBe(ORG_B)
    expect(cmdCtx.selectedOrganizationId).toBe(ORG_B)
    expect(cmdCtx.organizationIds).toEqual([ORG_B])
    expect(cmdCtx.organizationScope).toBe(scope)
  })

  it('refuses with 400 organization_scope_required when restricted user has no selected org (never falls back to home auth.orgId)', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_A,
      orgId: ORG_A,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
    })

    const result = await resolveElevenLabsRouteContext(makeRequest('GET'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.response.status).toBe(400)
    await expect(result.response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(mockIsIntegrationEnabled).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid and clears om_selected_org cookie on GET only', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_A,
      orgId: ORG_A,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
      selectionRejected: true,
    })

    const getRes = await resolveElevenLabsRouteContext(makeRequest('GET', `om_selected_org=${ORG_C}`))
    expect(getRes.ok).toBe(false)
    if (!getRes.ok) {
      expect(getRes.response.status).toBe(422)
      await expect(getRes.response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(getRes.response.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(getRes.response.headers.get('set-cookie')).toContain('Max-Age=0')
    }

    const postRes = await resolveElevenLabsRouteContext(makeRequest('POST', `om_selected_org=${ORG_C}`))
    expect(postRes.ok).toBe(false)
    if (!postRes.ok) {
      expect(postRes.response.status).toBe(422)
      await expect(postRes.response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(postRes.response.headers.get('set-cookie')).toBeNull()
    }
  })

  it('returns 403 when selectionRejected is caused by feature scope or empty allowedIds', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_A,
      orgId: ORG_A,
    })
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
      selectionRejected: true,
    })

    const res = await resolveElevenLabsRouteContext(makeRequest('GET', `om_selected_org=${ORG_A}`))
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.response.status).toBe(403)
      expect(res.response.headers.get('set-cookie')).toBeNull()
    }
  })

  it('returns 403 for explicitly empty filterIds or allowedIds', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_A,
      orgId: ORG_A,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_A,
    })

    const res = await resolveElevenLabsRouteContext(makeRequest('GET'))
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.response.status).toBe(403)
  })

  it('returns 400 organization_scope_required for om_selected_org=__all__ even for superadmin', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'sa-1',
      tenantId: TENANT_A,
      orgId: ORG_A,
      isSuperAdmin: true,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_A,
    })

    const res = await resolveElevenLabsRouteContext(makeRequest('GET', 'om_selected_org=__all__'))
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.response.status).toBe(400)
      await expect(res.response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    }
  })

  it('resolves validated home organization for superadmin with no om_selected_org cookie in own tenant', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'sa-1',
      tenantId: TENANT_A,
      orgId: ORG_A,
      isSuperAdmin: true,
    })
    mockResolveOrganizationScopeForRequest
      .mockResolvedValueOnce({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_A,
      })
      .mockResolvedValueOnce({
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
        tenantId: TENANT_A,
      })

    const res = await resolveElevenLabsRouteContext(makeRequest('GET'))
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.ctx.scope).toEqual({ tenantId: TENANT_A, organizationId: ORG_A })
      expect(res.ctx.auth.orgId).toBe(ORG_A)
    }
  })

  it('refuses superadmin viewing a foreign tenant without an organization selection (400)', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'sa-1',
      tenantId: TENANT_B,
      actorTenantId: TENANT_A,
      actorOrgId: ORG_A,
      orgId: null,
      isSuperAdmin: true,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_B,
    })

    const res = await resolveElevenLabsRouteContext(makeRequest('GET'))
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.response.status).toBe(400)
      await expect(res.response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    }
  })

  it('preserves CrudHttpError headers (Set-Cookie) in handleElevenLabsRouteError', () => {
    const err = new CrudHttpError(
      422,
      { error: 'Invalid selection', code: 'organization_selection_invalid' },
      { headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' } },
    )
    const response = handleElevenLabsRouteError(err, translate, 'test')
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
  })
})

describe('resolveCrudWriteOrganizationScope & assertExplicitBodyScopeMatches', () => {
  it('never falls back to raw ctx.auth.orgId when selectedOrganizationId and scope.selectedId are null', async () => {
    const ctx = {
      container: makeContainer(),
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
      organizationScope: { selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_A },
      selectedOrganizationId: null,
      organizationIds: [ORG_B],
      request: makeRequest('POST'),
    } as unknown as CrudCtx

    await expect(resolveCrudWriteOrganizationScope(ctx, translate, { key: 'k' })).rejects.toMatchObject({
      status: 400,
      body: { code: 'organization_scope_required' },
    })
  })

  it('rejects body organizationId or tenantId mismatch with 403', async () => {
    const ctx = {
      container: makeContainer(),
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_B },
      organizationScope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_A },
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_B],
      request: makeRequest('POST', `om_selected_org=${ORG_B}`),
    } as unknown as CrudCtx

    await expect(
      resolveCrudWriteOrganizationScope(ctx, translate, { organizationId: ORG_A }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      resolveCrudWriteOrganizationScope(ctx, translate, { organization_id: ORG_A }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      resolveCrudWriteOrganizationScope(ctx, translate, { tenantId: TENANT_B }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      resolveCrudWriteOrganizationScope(ctx, translate, { organizationId: ORG_B, tenantId: TENANT_A }),
    ).resolves.toEqual({ tenantId: TENANT_A, organizationId: ORG_B })
  })

  it('rejects non-string or blank explicit body organizationId with 400', () => {
    expect(() =>
      assertExplicitBodyScopeMatches({ organizationId: 123 }, { tenantId: TENANT_A, organizationId: ORG_B }, translate),
    ).toThrow(expect.objectContaining({ status: 400 }))

    expect(() =>
      assertExplicitBodyScopeMatches({ organizationId: '   ' }, { tenantId: TENANT_A, organizationId: ORG_B }, translate),
    ).toThrow(expect.objectContaining({ status: 400 }))
  })

  it('rejects empty organizationIds on write ctx with 403', async () => {
    const ctx = {
      container: makeContainer(),
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_B },
      organizationScope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_A },
      selectedOrganizationId: ORG_B,
      organizationIds: [],
      request: makeRequest('POST', `om_selected_org=${ORG_B}`),
    } as unknown as CrudCtx

    await expect(resolveCrudWriteOrganizationScope(ctx, translate, {})).rejects.toMatchObject({ status: 403 })
  })
})

describe('commands/scope — buildBindingCommandWhere & ensureBindingCommandScope', () => {
  it('fails closed (never falls back to raw auth.orgId) when selectedOrganizationId and organizationScope are absent', () => {
    const ctx = {
      container: makeContainer(),
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    } as unknown as CommandRuntimeContext

    const where = buildBindingCommandWhere(ctx, { id: 'binding-1' })
    expect(where).toMatchObject({ id: 'binding-1', organizationId: { $in: [] }, tenantId: TENANT_A })
    expect(() => ensureBindingCommandScope(ctx, { tenantId: TENANT_A, organizationId: ORG_A })).toThrow(
      expect.objectContaining({ status: 403 }),
    )
  })

  it('denies cross-org target (orgA) when scoped to orgB even if auth.orgId is orgA', () => {
    const ctx = {
      container: makeContainer(),
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
      organizationScope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_A },
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_B],
    } as unknown as CommandRuntimeContext

    const where = buildBindingCommandWhere(ctx, { id: 'binding-1' })
    expect(where).toMatchObject({ id: 'binding-1', organizationId: ORG_B, tenantId: TENANT_A })
    expect(() => ensureBindingCommandScope(ctx, { tenantId: TENANT_A, organizationId: ORG_A })).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => ensureBindingCommandScope(ctx, { tenantId: TENANT_A, organizationId: ORG_B })).not.toThrow()
  })

  it('fails closed on explicitly empty organizationIds or selectionRejected', () => {
    const emptyCtx = {
      container: makeContainer(),
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_B },
      organizationScope: { selectedId: ORG_B, filterIds: [], allowedIds: [], tenantId: TENANT_A },
      selectedOrganizationId: ORG_B,
      organizationIds: [],
    } as unknown as CommandRuntimeContext

    expect(buildBindingCommandWhere(emptyCtx, { id: 'b1' })).toMatchObject({ organizationId: { $in: [] } })
    expect(() => ensureBindingCommandScope(emptyCtx, { tenantId: TENANT_A, organizationId: ORG_B })).toThrow(
      expect.objectContaining({ status: 403 }),
    )
  })

  it('rejects non-superadmin tenant mismatch in resolveAuthorizedSingleOrgScope', async () => {
    await expect(
      resolveAuthorizedSingleOrgScope({
        container: makeContainer(),
        scope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_B },
        auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
        request: makeRequest('GET', `om_selected_org=${ORG_B}`),
        translate,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('fails closed in commands/scope when non-superadmin organizationScope.tenantId mismatches auth.tenantId, tenantId is missing, or selectedOrganizationId diverges from organizationScope.selectedId', () => {
    const mismatchedTenantCtx = {
      container: makeContainer(),
      auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_B },
      organizationScope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_B },
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_B],
    } as unknown as CommandRuntimeContext
    expect(buildBindingCommandWhere(mismatchedTenantCtx, { id: 'b1' })).toMatchObject({ organizationId: { $in: [] } })
    expect(() => ensureBindingCommandScope(mismatchedTenantCtx, { tenantId: TENANT_A, organizationId: ORG_B })).toThrow(
      expect.objectContaining({ status: 403 }),
    )

    const missingTenantCtx = {
      container: makeContainer(),
      auth: null,
      organizationScope: null,
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_B],
    } as unknown as CommandRuntimeContext
    expect(buildBindingCommandWhere(missingTenantCtx, { id: 'b1' })).toMatchObject({ organizationId: { $in: [] } })
    expect(() => ensureBindingCommandScope(missingTenantCtx, { tenantId: TENANT_A, organizationId: ORG_B })).toThrow(
      expect.objectContaining({ status: 403 }),
    )

    const divergentSelectedCtx = {
      container: makeContainer(),
      auth: { sub: 'sa-1', tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true },
      organizationScope: { selectedId: ORG_B, filterIds: null, allowedIds: null, tenantId: TENANT_A },
      selectedOrganizationId: ORG_A,
      organizationIds: null,
    } as unknown as CommandRuntimeContext
    expect(buildBindingCommandWhere(divergentSelectedCtx, { id: 'b1' })).toMatchObject({ organizationId: { $in: [] } })
    expect(() => ensureBindingCommandScope(divergentSelectedCtx, { tenantId: TENANT_A, organizationId: ORG_A })).toThrow(
      expect.objectContaining({ status: 403 }),
    )
  })
})
