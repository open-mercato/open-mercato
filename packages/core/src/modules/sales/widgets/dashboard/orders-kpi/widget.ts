import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type OrdersKpiSettings } from './config'
const OrdersKpiWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:orders-kpi:widget'

const widget: DashboardWidgetModule<OrdersKpiSettings> = {
  metadata: {
    id: 'dashboards.analytics.ordersKpi',
    visualization: 'kpi',
    intent: {
      answers: ['How many orders came in?', 'Is order volume changing?'],
      whenToUse: 'Sales and operations overviews; together with revenue it explains whether growth comes from volume or basket size.',
      whenNotToUse: 'When the goal is only about money or only about customers.',
      pairsWith: ['dashboards.analytics.revenueKpi', 'dashboards.analytics.aovKpi', 'dashboards.analytics.ordersByStatus'],
      maxPerView: 1,
      placement: 'top',
    },
    title: 'Orders',
    description: 'Total order count with period comparison',
    features: ['analytics.view', 'sales.orders.view'],
    defaultSize: 'sm',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'sales', 'kpi'],
    category: 'analytics',
    icon: 'shopping-cart',
    supportsRefresh: true,
    hideCardHeader: true,
    respectsDashboardDateRange: true,
  },
  Widget: OrdersKpiWidget,
  hydrateSettings,
  dehydrateSettings: (s) => ({ dateRangeMode: s.dateRangeMode, dateRange: s.dateRange, showComparison: s.showComparison, signalMode: s.signalMode }),
}

export default widget
