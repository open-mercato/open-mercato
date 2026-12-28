import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type OrdersByStatusSettings } from './config'
const OrdersByStatusWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:orders-by-status:widget'

const widget: DashboardWidgetModule<OrdersByStatusSettings> = {
  metadata: {
    id: 'dashboards.analytics.ordersByStatus',
    visualization: 'donut',
    intent: {
      answers: ['Where are orders in their lifecycle?', 'How many orders are pending, paid, shipped or cancelled?'],
      whenToUse: 'Operations and fulfillment goals; spotting bottlenecks between statuses.',
      whenNotToUse: 'Pure revenue or marketing goals.',
      pairsWith: ['dashboards.analytics.ordersKpi', 'sales.dashboard.newOrders'],
      maxPerView: 1,
      placement: 'middle',
    },
    title: 'Orders by Status',
    description: 'Distribution of orders by status',
    features: ['analytics.view', 'sales.orders.view'],
    defaultSize: 'sm',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'sales', 'chart'],
    category: 'analytics',
    icon: 'pie-chart',
    supportsRefresh: true,
    respectsDashboardDateRange: true,
  },
  Widget: OrdersByStatusWidget,
  hydrateSettings,
  dehydrateSettings: (s) => ({ dateRangeMode: s.dateRangeMode, dateRange: s.dateRange, variant: s.variant }),
}

export default widget
