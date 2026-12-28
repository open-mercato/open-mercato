/** @jest-environment node */
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeMock = jest.fn()
const createRequestContainerMock = jest.fn()
const getRequestScopeContainerMock = jest.fn()
const container = { resolve: jest.fn() }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/request-scope', () => ({
  getRequestScopeContainer: (...args: unknown[]) => getRequestScopeContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

import { resolveRouteContext, type RouteContext } from '../helpers'

const request = () => new Request('http://localhost/api/product_configurator/models/validate', { method: 'POST' })

beforeEach(() => {
  jest.clearAllMocks()
  createRequestContainerMock.mockResolvedValue(container)
  getRequestScopeContainerMock.mockReturnValue(null)
})

describe('resolveRouteContext', () => {
  it('uses the tenant of the resolved scope for a superadmin acting in another tenant', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: 'admin-1', tenantId: OTHER_TENANT_ID, orgId: null, isSuperAdmin: true })
    resolveOrganizationScopeMock.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: null, tenantId: TENANT_ID })

    const context = (await resolveRouteContext(request())) as RouteContext

    expect(context.scope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(context.ctx.auth).toEqual({ sub: 'admin-1', tenantId: TENANT_ID, orgId: ORG_ID, isSuperAdmin: true })
    expect(context.ctx.selectedOrganizationId).toBe(ORG_ID)
    expect(context.userId).toBe('admin-1')
  })

  it('falls back to the token tenant when the scope names none', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID })
    resolveOrganizationScopeMock.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: null, tenantId: null })

    const context = (await resolveRouteContext(request())) as RouteContext

    expect(context.scope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it('answers 401 without an authenticated user and does not create a request container', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)

    const response = (await resolveRouteContext(request())) as Response

    expect(response.status).toBe(401)
    expect(createRequestContainerMock).not.toHaveBeenCalled()
    expect(resolveOrganizationScopeMock).not.toHaveBeenCalled()
  })

  it('reuses the active request-scope container and dispatcher auth instead of re-bootstrapping', async () => {
    const scopedContainer = { resolve: jest.fn() }
    getRequestScopeContainerMock.mockReturnValue(scopedContainer)
    resolveOrganizationScopeMock.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: null, tenantId: TENANT_ID })

    const context = (await resolveRouteContext(request(), {
      auth: { sub: 'user-2', tenantId: TENANT_ID, orgId: ORG_ID },
    })) as RouteContext

    expect(getAuthFromRequestMock).not.toHaveBeenCalled()
    expect(createRequestContainerMock).not.toHaveBeenCalled()
    expect(context.ctx.container).toBe(scopedContainer)
    expect(context.userId).toBe('user-2')
  })

  it('answers 401 for a token whose tenant is not a UUID, like makeCrudRoute', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: 'not-a-uuid', orgId: ORG_ID })

    const response = (await resolveRouteContext(request())) as Response

    expect(response.status).toBe(401)
    expect(resolveOrganizationScopeMock).not.toHaveBeenCalled()
  })

  it('answers 400 organization_scope_required when no single organization is selected', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID })
    resolveOrganizationScopeMock.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: null, tenantId: TENANT_ID, selectionRejected: true })

    const response = (await resolveRouteContext(request())) as Response

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
  })
})
