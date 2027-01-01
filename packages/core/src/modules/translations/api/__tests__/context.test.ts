/** @jest-environment node */

const createRequestContainerMock = jest.fn()
const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn(() => false)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  requireTranslationFeatures,
  resolveTranslationsRouteContext,
  type TranslationsRouteContext,
} from '../context'
import {
  buildCrudErrorResponse,
  isOrganizationAllowedByScope,
  resolveAuthorizedSingleOrgScope,
  resolveAuthorizedTenantWideScope,
} from '../../lib/authorizedOrgScope'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_B_CHILD = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'

const mockDb = { selectFrom: jest.fn() }
const mockEm = { getKysely: jest.fn(() => mockDb) }
const mockRbac = {
  userHasAllFeatures: jest.fn(),
  resolveFeatureOrganizationAccess: jest.fn(),
}
const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return mockEm
    if (name === 'rbacService') return mockRbac
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

function makeRequest(method: string, cookie?: string): Request {
  const headers = new Headers()
  if (cookie) headers.set('cookie', cookie)
  return new Request('http://localhost/api/translations/catalog:catalog_product/p1', { method, headers })
}

async function captureCrudError(fn: () => Promise<unknown>) {
  try {
    await fn()
    throw new Error('Expected CrudHttpError to be thrown')
  } catch (err) {
    expect(isCrudHttpError(err)).toBe(true)
    return err as { status: number; body: Record<string, unknown>; headers?: HeadersInit }
  }
}

describe('resolveTranslationsRouteContext and authorizedOrgScope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    createRequestContainerMock.mockResolvedValue(mockContainer)
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockRbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true })
  })

  describe('authentication and tenant validation', () => {
    it('rejects missing auth with 401', async () => {
      getAuthFromRequestMock.mockResolvedValue(null)
      const err = await captureCrudError(() => resolveTranslationsRouteContext(makeRequest('GET')))
      expect(err.status).toBe(401)
      expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
    })

    it('rejects blank auth.sub with 401', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: '   ', tenantId: TENANT_A, orgId: ORG_A })
      const err = await captureCrudError(() => resolveTranslationsRouteContext(makeRequest('GET')))
      expect(err.status).toBe(401)
    })

    it('rejects non-superadmin missing tenantId with 401', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: null, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: null,
      })
      const err = await captureCrudError(() => resolveTranslationsRouteContext(makeRequest('GET')))
      expect(err.status).toBe(401)
    })

    it('rejects non-superadmin cross-tenant scope mismatch with 403', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_B,
      })
      const err = await captureCrudError(() => resolveTranslationsRouteContext(makeRequest('GET')))
      expect(err.status).toBe(403)
    })
  })

  describe('selectionRejected handling (422 vs 403 + GET-only cookie clear)', () => {
    it('returns 422 organization_selection_invalid and clears om_selected_org cookie on GET', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_A,
        selectionRejected: true,
      })

      const err = await captureCrudError(() =>
        resolveTranslationsRouteContext(makeRequest('GET', `om_selected_org=${ORG_A}`)),
      )
      expect(err.status).toBe(422)
      expect(err.body.code).toBe('organization_selection_invalid')
      const res = buildCrudErrorResponse(err as never)
      expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(res.headers.get('set-cookie')).toContain('Max-Age=0')
    })

    it.each(['PUT', 'DELETE'])('returns 422 organization_selection_invalid WITHOUT clearing cookie on %s', async (method) => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_A,
        selectionRejected: true,
      })

      const err = await captureCrudError(() =>
        resolveTranslationsRouteContext(makeRequest(method, `om_selected_org=${ORG_A}`)),
      )
      expect(err.status).toBe(422)
      expect(err.body.code).toBe('organization_selection_invalid')
      const res = buildCrudErrorResponse(err as never)
      expect(res.headers.get('set-cookie')).toBeNull()
    })

    it('returns 403 without clearing cookie when selection was rejected by feature scope', async () => {
      isSelectionRejectedByFeatureScopeMock.mockReturnValue(true)
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        tenantId: TENANT_A,
        selectionRejected: true,
      })

      const err = await captureCrudError(() =>
        resolveTranslationsRouteContext(makeRequest('GET', `om_selected_org=${ORG_A}`)),
      )
      expect(err.status).toBe(403)
      const res = buildCrudErrorResponse(err as never)
      expect(res.headers.get('set-cookie')).toBeNull()
    })

    it('returns 403 without clearing cookie when selectionRejected accompanies empty allowedIds', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId: TENANT_A,
        selectionRejected: true,
      })

      const err = await captureCrudError(() =>
        resolveTranslationsRouteContext(makeRequest('GET', `om_selected_org=${ORG_A}`)),
      )
      expect(err.status).toBe(403)
      const res = buildCrudErrorResponse(err as never)
      expect(res.headers.get('set-cookie')).toBeNull()
    })
  })

  describe('single-organization entity translation routes (default mode)', () => {
    it('fails closed with 400 organization_scope_required when restricted user has home orgA but no selectedId (zero raw auth.orgId fallback)', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_A,
      })

      const err = await captureCrudError(() => resolveTranslationsRouteContext(makeRequest('GET')))
      expect(err.status).toBe(400)
      expect(err.body.code).toBe('organization_scope_required')
    })

    it('rejects explicit om_selected_org=__all__ with 400 organization_scope_required even for superadmin', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_A,
      })

      const err = await captureCrudError(() =>
        resolveTranslationsRouteContext(makeRequest('PUT', 'om_selected_org=__all__')),
      )
      expect(err.status).toBe(400)
      expect(err.body.code).toBe('organization_scope_required')
    })

    it('rejects explicitly empty filterIds: [] with 403', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId: TENANT_A,
      })

      const err = await captureCrudError(() => resolveTranslationsRouteContext(makeRequest('GET')))
      expect(err.status).toBe(403)
    })

    it('rejects unresolved scope sentinel (tenantId: null) with 400 organization_scope_required', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: null,
      })

      const err = await captureCrudError(() => resolveTranslationsRouteContext(makeRequest('GET')))
      expect(err.status).toBe(400)
      expect(err.body.code).toBe('organization_scope_required')
    })

    it('rewrites auth.orgId and commandCtx.organizationIds to the authorized Org B selection (never leaking home Org A)', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      const scope = {
        selectedId: ORG_B,
        filterIds: [ORG_B, ORG_B_CHILD],
        allowedIds: [ORG_B, ORG_B_CHILD],
        tenantId: TENANT_A,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(scope)

      const ctx = await resolveTranslationsRouteContext(makeRequest('PUT', `om_selected_org=${ORG_B}`))
      expect(ctx.tenantId).toBe(TENANT_A)
      expect(ctx.organizationId).toBe(ORG_B)
      expect(ctx.auth.orgId).toBe(ORG_B)
      expect(ctx.commandCtx.auth?.orgId).toBe(ORG_B)
      expect(ctx.commandCtx.selectedOrganizationId).toBe(ORG_B)
      expect(ctx.commandCtx.organizationIds).toEqual([ORG_B, ORG_B_CHILD])
      expect(ctx.commandCtx.organizationScope).toBe(scope)
    })

    it('allows same-tenant cold-start superadmin without cookie by validating home org through resolveOrganizationScopeForRequest', async () => {
      getAuthFromRequestMock.mockResolvedValue({
        sub: USER_ID,
        tenantId: TENANT_A,
        orgId: ORG_A,
        isSuperAdmin: true,
      })
      const unrestrictedScope = {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_A,
      }
      const verifiedHomeScope = {
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
        tenantId: TENANT_A,
      }
      resolveOrganizationScopeForRequestMock
        .mockResolvedValueOnce(unrestrictedScope)
        .mockResolvedValueOnce(verifiedHomeScope)

      const ctx = await resolveTranslationsRouteContext(makeRequest('PUT'))
      expect(resolveOrganizationScopeForRequestMock).toHaveBeenCalledTimes(2)
      expect(resolveOrganizationScopeForRequestMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ selectedId: ORG_A }),
      )
      expect(ctx.organizationId).toBe(ORG_A)
      expect(ctx.auth.orgId).toBe(ORG_A)
      expect(ctx.commandCtx.organizationIds).toEqual([ORG_A])
    })

    it('refuses cross-tenant superadmin without org cookie with 400 organization_scope_required (no Tenant A home org leak)', async () => {
      getAuthFromRequestMock.mockResolvedValue({
        sub: USER_ID,
        tenantId: TENANT_B,
        actorTenantId: TENANT_A,
        orgId: null,
        actorOrgId: ORG_A,
        isSuperAdmin: true,
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_B,
      })

      const err = await captureCrudError(() => resolveTranslationsRouteContext(makeRequest('PUT')))
      expect(err.status).toBe(400)
      expect(err.body.code).toBe('organization_scope_required')
    })

    it('fails closed to 403 if selectedId is not in scope.allowedIds', async () => {
      const err = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: {
            selectedId: ORG_A,
            filterIds: [ORG_B],
            allowedIds: [ORG_B],
            tenantId: TENANT_A,
          },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false },
          request: makeRequest('GET'),
        }),
      )
      expect(err.status).toBe(403)
    })
  })

  describe('tenant-wide locales routes (allowAllOrganizations: true)', () => {
    it('allows All organizations for unrestricted principal with null orgId (zero raw auth.orgId fallback)', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_A,
      })

      const ctx = await resolveTranslationsRouteContext(
        makeRequest('GET', 'om_selected_org=__all__'),
        { allowAllOrganizations: true },
      )
      expect(ctx.tenantId).toBe(TENANT_A)
      expect(ctx.organizationId).toBeNull()
      expect(ctx.auth.orgId).toBeNull()
      expect(ctx.commandCtx.auth?.orgId).toBeNull()
      expect(ctx.commandCtx.organizationIds).toBeNull()
    })

    it('allows restricted Org B user without cookie on tenant-wide read while keeping validated organizationIds=[orgB] and orgId=null', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_A,
      })

      const ctx = await resolveTranslationsRouteContext(makeRequest('GET'), { allowAllOrganizations: true })
      expect(ctx.tenantId).toBe(TENANT_A)
      expect(ctx.organizationId).toBeNull()
      expect(ctx.auth.orgId).toBeNull()
      expect(ctx.commandCtx.organizationIds).toEqual([ORG_B])
    })

    it('still rejects selectionRejected with 422 (+ cookie clear on GET only) on tenant-wide routes', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_A,
        selectionRejected: true,
      })

      const getErr = await captureCrudError(() =>
        resolveTranslationsRouteContext(makeRequest('GET', `om_selected_org=${ORG_A}`), { allowAllOrganizations: true }),
      )
      expect(getErr.status).toBe(422)
      expect(getErr.body.code).toBe('organization_selection_invalid')
      expect(buildCrudErrorResponse(getErr as never).headers.get('set-cookie')).toContain('om_selected_org=;')

      const putErr = await captureCrudError(() =>
        resolveTranslationsRouteContext(makeRequest('PUT', `om_selected_org=${ORG_A}`), { allowAllOrganizations: true }),
      )
      expect(putErr.status).toBe(422)
      expect(putErr.body.code).toBe('organization_selection_invalid')
      expect(buildCrudErrorResponse(putErr as never).headers.get('set-cookie')).toBeNull()
    })

    it('still rejects explicitly empty scope with 403 on tenant-wide routes', () => {
      expect(() =>
        resolveAuthorizedTenantWideScope({
          scope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_A },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false },
          request: makeRequest('GET'),
        }),
      ).toThrow(expect.objectContaining({ status: 403 }))
    })
  })

  describe('requireTranslationFeatures and helper guards', () => {
    it('requires unrestricted tenant-wide feature access when context.organizationId is null', async () => {
      const ctx = {
        container: mockContainer,
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: null },
        em: mockEm,
        db: mockDb,
        organizationId: null,
        tenantId: TENANT_A,
        commandCtx: {} as never,
      } as unknown as TranslationsRouteContext

      mockRbac.resolveFeatureOrganizationAccess.mockResolvedValueOnce({ unrestricted: false })
      await expect(requireTranslationFeatures(ctx, ['translations.manage'])).rejects.toMatchObject({ status: 403 })
      expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()

      mockRbac.resolveFeatureOrganizationAccess.mockResolvedValueOnce({ unrestricted: true })
      await expect(requireTranslationFeatures(ctx, ['translations.manage'])).resolves.toBeUndefined()
    })

    it('validates isOrganizationAllowedByScope against unresolved, allowedIds, and filterIds', () => {
      expect(isOrganizationAllowedByScope(null, ORG_A)).toBe(false)
      expect(isOrganizationAllowedByScope({ selectedId: null, filterIds: null, allowedIds: null, tenantId: null }, ORG_A)).toBe(false)
      expect(isOrganizationAllowedByScope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_A }, ORG_A)).toBe(false)
      expect(isOrganizationAllowedByScope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_A }, ORG_B)).toBe(true)
    })
  })
})
