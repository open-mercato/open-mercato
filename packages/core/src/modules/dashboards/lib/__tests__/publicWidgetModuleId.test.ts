import { resolvePublicWidgetModuleId } from '../publicWidgetModuleId'

describe('resolvePublicWidgetModuleId', () => {
  it('keeps the dashboards module id for relocated analytics widgets', () => {
    expect(resolvePublicWidgetModuleId({
      key: 'dashboards:revenue-kpi:widget',
      moduleId: 'sales',
      metadata: { id: 'dashboards.analytics.revenueKpi' },
    })).toBe('dashboards')
  })

  it('returns the owning module id for widgets that were not relocated', () => {
    expect(resolvePublicWidgetModuleId({
      key: 'sales:new-orders:widget',
      moduleId: 'sales',
      metadata: { id: 'sales.dashboard.newOrders' },
    })).toBe('sales')
    expect(resolvePublicWidgetModuleId({
      key: 'dashboards:custom:widget',
      moduleId: 'customers',
      metadata: { id: 'customers.dashboard.custom' },
    })).toBe('customers')
  })
})
