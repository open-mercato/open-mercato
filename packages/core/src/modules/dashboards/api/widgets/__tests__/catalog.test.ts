import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { resolveDashboardOrganization } from '@open-mercato/core/modules/dashboards/lib/layoutScope'
import { GET } from '../catalog'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/dashboards/lib/widgets', () => ({ loadAllWidgets: jest.fn() }))
jest.mock('@open-mercato/core/modules/dashboards/lib/layoutScope', () => ({ resolveDashboardOrganization: jest.fn() }))

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgA = '22222222-2222-4222-8222-222222222222'
const orgB = '33333333-3333-4333-8333-333333333333'

beforeEach(() => {
  jest.clearAllMocks()
})

it('keeps the public module and loader key of a relocated analytics widget', async () => {
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId, orgId: orgA } as NonNullable<
    Awaited<ReturnType<typeof getAuthFromRequest>>
  >)
  jest.mocked(resolveDashboardOrganization).mockResolvedValue(orgA)
  jest.mocked(createRequestContainer).mockResolvedValue({
    resolve: () => ({
      loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: false, features: ['dashboards.admin.assign-widgets'] }),
      userHasAllFeatures: jest.fn().mockResolvedValue(true),
    }),
  } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  jest.mocked(loadAllWidgets).mockResolvedValue([
    {
      moduleId: 'sales',
      key: 'dashboards:revenue-kpi:widget',
      metadata: { id: 'dashboards.analytics.revenueKpi', title: 'Revenue' },
      Widget: () => null,
    },
    {
      moduleId: 'sales',
      key: 'sales:new-orders:widget',
      metadata: { id: 'sales.dashboard.newOrders', title: 'New orders' },
      Widget: () => null,
    },
  ])

  const result = await GET(new Request('http://localhost/api/dashboards/widgets/catalog'))
  expect(result.status).toBe(200)
  expect((await result.json()).items).toEqual([
    expect.objectContaining({
      id: 'dashboards.analytics.revenueKpi', moduleId: 'dashboards', loaderKey: 'dashboards:revenue-kpi:widget',
    }),
    expect.objectContaining({
      id: 'sales.dashboard.newOrders', moduleId: 'sales', loaderKey: 'sales:new-orders:widget',
    }),
  ])
})

it('evaluates assign-widgets permission in the authorized selected organization rather than home auth.orgId', async () => {
  const userHasAllFeatures = jest.fn(async (_sub: string, _features: string[], scope: { organizationId: string | null }) => (
    scope.organizationId === orgB
  ))
  const loadAcl = jest.fn(async (_sub: string, scope: { organizationId: string | null }) => ({
    isSuperAdmin: false,
    features: scope.organizationId === orgB ? ['dashboards.admin.assign-widgets'] : [],
  }))
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId, orgId: orgA } as NonNullable<
    Awaited<ReturnType<typeof getAuthFromRequest>>
  >)
  jest.mocked(createRequestContainer).mockResolvedValue({
    resolve: () => ({ loadAcl, userHasAllFeatures }),
  } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  jest.mocked(loadAllWidgets).mockResolvedValue([])

  jest.mocked(resolveDashboardOrganization).mockResolvedValueOnce(orgB)
  const allowed = await GET(new Request('http://localhost/api/dashboards/widgets/catalog'))
  expect(allowed.status).toBe(200)
  expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['dashboards.admin.assign-widgets'], { tenantId, organizationId: orgB })
  expect(loadAcl).not.toHaveBeenCalled()

  jest.mocked(resolveDashboardOrganization).mockResolvedValueOnce(orgA)
  const denied = await GET(new Request('http://localhost/api/dashboards/widgets/catalog'))
  expect(denied.status).toBe(403)
  expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['dashboards.admin.assign-widgets'], { tenantId, organizationId: orgA })
  expect(loadAcl).not.toHaveBeenCalled()
})

it('propagates 403/422 from resolveDashboardOrganization without loading widgets', async () => {
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId, orgId: orgA } as NonNullable<
    Awaited<ReturnType<typeof getAuthFromRequest>>
  >)
  jest.mocked(createRequestContainer).mockResolvedValue({
    resolve: () => ({ loadAcl: jest.fn(), userHasAllFeatures: jest.fn() }),
  } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  jest.mocked(resolveDashboardOrganization).mockResolvedValueOnce(
    new Response(JSON.stringify({ code: 'organization_selection_invalid' }), { status: 422 }),
  )

  const res = await GET(new Request('http://localhost/api/dashboards/widgets/catalog'))
  expect(res.status).toBe(422)
  expect(loadAllWidgets).not.toHaveBeenCalled()
})

it('denies an org-restricted non-superadmin when authorized organization resolves to null', async () => {
  const resolveFeatureOrganizationAccess = jest.fn(async () => ({ unrestricted: false }))
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId, orgId: null } as NonNullable<
    Awaited<ReturnType<typeof getAuthFromRequest>>
  >)
  jest.mocked(resolveDashboardOrganization).mockResolvedValueOnce(null)
  jest.mocked(createRequestContainer).mockResolvedValue({
    resolve: () => ({
      loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: false, features: ['dashboards.admin.assign-widgets'] }),
      resolveFeatureOrganizationAccess,
    }),
  } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)

  const res = await GET(new Request('http://localhost/api/dashboards/widgets/catalog'))
  expect(res.status).toBe(403)
  expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith('user-1', ['dashboards.admin.assign-widgets'], { tenantId })
  expect(loadAllWidgets).not.toHaveBeenCalled()
})

it('allows a superadmin when authorized organization and tenant resolve to null', async () => {
  const loadAcl = jest.fn().mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'super-1', tenantId: null, orgId: null, isSuperAdmin: true } as NonNullable<
    Awaited<ReturnType<typeof getAuthFromRequest>>
  >)
  jest.mocked(resolveDashboardOrganization).mockResolvedValueOnce(null)
  jest.mocked(createRequestContainer).mockResolvedValue({
    resolve: () => ({ loadAcl, userHasAllFeatures: jest.fn() }),
  } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  jest.mocked(loadAllWidgets).mockResolvedValue([])

  const res = await GET(new Request('http://localhost/api/dashboards/widgets/catalog'))
  expect(res.status).toBe(200)
  expect(loadAcl).toHaveBeenCalledWith('super-1', { tenantId: null, organizationId: null })
})

it('allows an unrestricted tenant-wide non-superadmin when authorized organization resolves to null', async () => {
  const resolveFeatureOrganizationAccess = jest.fn(async () => ({ unrestricted: true }))
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'admin-1', tenantId, orgId: null } as NonNullable<
    Awaited<ReturnType<typeof getAuthFromRequest>>
  >)
  jest.mocked(resolveDashboardOrganization).mockResolvedValueOnce(null)
  jest.mocked(createRequestContainer).mockResolvedValue({
    resolve: () => ({
      loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: false, features: ['dashboards.admin.assign-widgets'], organizations: null }),
      resolveFeatureOrganizationAccess,
    }),
  } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  jest.mocked(loadAllWidgets).mockResolvedValue([])

  const res = await GET(new Request('http://localhost/api/dashboards/widgets/catalog'))
  expect(res.status).toBe(200)
  expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith('admin-1', ['dashboards.admin.assign-widgets'], { tenantId })
})
