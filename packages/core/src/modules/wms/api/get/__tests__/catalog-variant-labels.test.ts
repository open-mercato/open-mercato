/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '11111111-1111-4111-8111-111111111112'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const ALLOWED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const REJECTED_ORG_ID = '44444444-4444-4444-8444-444444444444'
const VARIANT_ID = '55555555-5555-4555-8555-555555555555'

const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn()
const listCatalogVariantLabelsMock = jest.fn()
const resolveContainerService = jest.fn()

const container = { resolve: resolveContainerService }

const createRequestContainerMock = jest.fn(async () => container)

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

jest.mock('../../../lib/listLabelLookup', () => {
  const actual = jest.requireActual('../../../lib/listLabelLookup')
  return {
    ...actual,
    listCatalogVariantLabels: (...args: unknown[]) => listCatalogVariantLabelsMock(...args),
  }
})

import { CLEAR_SELECTED_ORG_COOKIE } from '../../../lib/scanDashboardOrgScope'
import { GET } from '../catalog-variant-labels'

describe('GET /api/wms/catalog-variant-labels organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    getAuthFromRequestMock.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: false,
    })
    resolveContainerService.mockImplementation((name: string) => {
      if (name === 'queryEngine') return {}
      throw new Error(`Unexpected resolve: ${name}`)
    })
    listCatalogVariantLabelsMock.mockResolvedValue({
      items: [{ id: VARIANT_ID, sku: 'SKU-B', name: 'Variant B', is_active: true }],
      total: 1,
      totalPages: 1,
    })
  })

  it('returns 401 when unauthenticated without creating a request container or resolving org scope', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)
    const response = await GET(new Request('http://localhost/api/wms/catalog-variant-labels'))
    expect(response.status).toBe(401)
    expect(createRequestContainerMock).not.toHaveBeenCalled()
    expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
    expect(listCatalogVariantLabelsMock).not.toHaveBeenCalled()
  })

  it('fails closed with 422 and clears om_selected_org cookie when selectionRejected is true', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      selectionRejected: true,
    })

    const response = await GET(new Request('http://localhost/api/wms/catalog-variant-labels', {
      headers: { cookie: `om_selected_org=${REJECTED_ORG_ID}` },
    }))

    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(listCatalogVariantLabelsMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 without clearing cookie when rejected by feature scope', async () => {
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(true)
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [ALLOWED_ORG_ID],
      selectionRejected: true,
    })

    const response = await GET(new Request('http://localhost/api/wms/catalog-variant-labels', {
      headers: { cookie: `om_selected_org=${HOME_ORG_ID}` },
    }))

    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(listCatalogVariantLabelsMock).not.toHaveBeenCalled()
  })

  it('denies explicitly empty scope and unauthorized home org A fallback with 403', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })
    const emptyRes = await GET(new Request('http://localhost/api/wms/catalog-variant-labels'))
    expect(emptyRes.status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })
    const homeFallbackRes = await GET(new Request('http://localhost/api/wms/catalog-variant-labels'))
    expect(homeFallbackRes.status).toBe(403)
    expect(listCatalogVariantLabelsMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on cross-tenant mismatch and 400 on unresolved sentinel or __all__', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId: OTHER_TENANT_ID,
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })
    const tenantMismatchRes = await GET(new Request('http://localhost/api/wms/catalog-variant-labels'))
    expect(tenantMismatchRes.status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId: null,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const sentinelRes = await GET(new Request('http://localhost/api/wms/catalog-variant-labels'))
    expect(sentinelRes.status).toBe(400)
    await expect(sentinelRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const allOrgsRes = await GET(new Request('http://localhost/api/wms/catalog-variant-labels', {
      headers: { cookie: 'om_selected_org=__all__' },
    }))
    expect(allOrgsRes.status).toBe(400)
    await expect(allOrgsRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(listCatalogVariantLabelsMock).not.toHaveBeenCalled()
  })

  it('queries catalog variant labels strictly in selected authorized org B', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })

    const response = await GET(new Request('http://localhost/api/wms/catalog-variant-labels?search=SKU-B', {
      headers: { cookie: `om_selected_org=${ALLOWED_ORG_ID}` },
    }))

    expect(response.status).toBe(200)
    expect(listCatalogVariantLabelsMock).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: ALLOWED_ORG_ID },
      expect.objectContaining({ search: 'SKU-B' }),
    )
  })
})
