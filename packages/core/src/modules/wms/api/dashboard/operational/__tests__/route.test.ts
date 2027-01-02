/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '11111111-1111-4111-8111-111111111112'
const organizationId = '22222222-2222-4222-8222-222222222222'
const allowedOrgId = '33333333-3333-4333-8333-333333333333'
const rejectedOrgId = '44444444-4444-4444-8444-444444444444'

const resolveContainerService = jest.fn()
const container = { resolve: resolveContainerService }
const loadOperationalDashboardMock = jest.fn()
const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

jest.mock('../../../../lib/loadOperationalDashboard', () => ({
  loadOperationalDashboard: (...args: unknown[]) => loadOperationalDashboardMock(...args),
  OperationalDashboardWarehouseNotFoundError: class OperationalDashboardWarehouseNotFoundError extends Error {},
}))

import { CLEAR_SELECTED_ORG_COOKIE } from '../../../../lib/scanDashboardOrgScope'
import { GET } from '../route'

const emptyDashboardPayload = {
  lastUpdatedAt: '2026-01-01T00:00:00.000Z',
  warehouseId: null,
  kpis: [],
  expiryLots: [],
  monthlyTrends: [],
  recentActivity: [],
}

describe('WMS operational dashboard organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    getAuthFromRequestMock.mockResolvedValue({
      sub: 'user-1',
      tenantId,
      orgId: organizationId,
      isSuperAdmin: false,
    })
    resolveContainerService.mockImplementation((name: string) => {
      if (name === 'em') return { fork: jest.fn(() => ({})) }
      throw new Error(`Unexpected resolve: ${name}`)
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
      tenantId,
    })
    loadOperationalDashboardMock.mockResolvedValue(emptyDashboardPayload)
  })

  it('denies an explicit empty scope before resolving or calling the dashboard data layer', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })

    const response = await GET(new Request('http://localhost/api/wms/dashboard/operational'))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(resolveContainerService).not.toHaveBeenCalled()
    expect(loadOperationalDashboardMock).not.toHaveBeenCalled()
  })

  it('denies home org A when role is limited to org B and no organization is selected', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: null,
      filterIds: [allowedOrgId],
      allowedIds: [allowedOrgId],
      tenantId,
    })

    const response = await GET(new Request('http://localhost/api/wms/dashboard/operational'))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(resolveContainerService).not.toHaveBeenCalled()
    expect(loadOperationalDashboardMock).not.toHaveBeenCalled()
  })

  it('fails closed with 422 and clears om_selected_org cookie when selectionRejected is true', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: null,
      filterIds: [allowedOrgId],
      allowedIds: [allowedOrgId],
      tenantId,
      selectionRejected: true,
    })

    const response = await GET(new Request('http://localhost/api/wms/dashboard/operational', {
      headers: { cookie: `om_selected_org=${rejectedOrgId}` },
    }))

    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(loadOperationalDashboardMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 without clearing cookie when selection is rejected by feature scope', async () => {
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(true)
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [allowedOrgId],
      tenantId,
      selectionRejected: true,
    })

    const response = await GET(new Request('http://localhost/api/wms/dashboard/operational', {
      headers: { cookie: `om_selected_org=${organizationId}` },
    }))

    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(loadOperationalDashboardMock).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required (not 401) on unresolved scope sentinels, __all__, or missing single org', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: null,
    })
    const sentinelRes = await GET(new Request('http://localhost/api/wms/dashboard/operational'))
    expect(sentinelRes.status).toBe(400)
    await expect(sentinelRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    const allOrgsRes = await GET(new Request('http://localhost/api/wms/dashboard/operational', {
      headers: { cookie: 'om_selected_org=__all__' },
    }))
    expect(allOrgsRes.status).toBe(400)
    await expect(allOrgsRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    const missingSelectedRes = await GET(new Request('http://localhost/api/wms/dashboard/operational'))
    expect(missingSelectedRes.status).toBe(400)
    await expect(missingSelectedRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(loadOperationalDashboardMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on cross-tenant scope mismatch', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: allowedOrgId,
      filterIds: [allowedOrgId],
      allowedIds: [allowedOrgId],
      tenantId: otherTenantId,
    })

    const response = await GET(new Request('http://localhost/api/wms/dashboard/operational'))
    expect(response.status).toBe(403)
    expect(loadOperationalDashboardMock).not.toHaveBeenCalled()
  })

  it('scopes loadOperationalDashboard to selected authorized org B instead of home org A', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: allowedOrgId,
      filterIds: [allowedOrgId],
      allowedIds: [allowedOrgId],
      tenantId,
    })

    const response = await GET(new Request('http://localhost/api/wms/dashboard/operational', {
      headers: { cookie: `om_selected_org=${allowedOrgId}` },
    }))

    expect(response.status).toBe(200)
    expect(loadOperationalDashboardMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId: allowedOrgId,
        tenantId,
      }),
    )
  })
})
