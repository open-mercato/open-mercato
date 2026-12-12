import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { GET } from '../catalog'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/dashboards/lib/widgets', () => ({ loadAllWidgets: jest.fn() }))

it('keeps the public module and loader key of a relocated analytics widget', async () => {
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1' } as NonNullable<
    Awaited<ReturnType<typeof getAuthFromRequest>>
  >)
  jest.mocked(createRequestContainer).mockResolvedValue({
    resolve: () => ({ userHasAllFeatures: jest.fn().mockResolvedValue(true) }),
  } as Awaited<ReturnType<typeof createRequestContainer>>)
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
