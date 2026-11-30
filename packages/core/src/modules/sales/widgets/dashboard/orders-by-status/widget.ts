import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type OrdersByStatusSettings } from './config'
const OrdersByStatusWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:orders-by-status:widget'

const widget: DashboardWidgetModule<OrdersByStatusSettings> = {
  metadata: {
    id: 'dashboards.analytics.ordersByStatus',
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
