import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type TopCustomersSettings } from './config'
const TopCustomersWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:top-customers:widget'

const widget: DashboardWidgetModule<TopCustomersSettings> = {
  metadata: {
    id: 'dashboards.analytics.topCustomers',
    visualization: 'table',
    intent: {
      answers: ['Which customers bring the most revenue?', 'How concentrated is revenue among customers?'],
      whenToUse: 'Key-account, B2B and retention goals.',
      whenNotToUse: 'Anonymous retail where single customers do not matter.',
      pairsWith: ['dashboards.analytics.topProducts'],
      maxPerView: 1,
      placement: 'bottom',
    },
    title: 'Top Customers',
    description: 'Top customers by revenue',
    features: ['analytics.view', 'sales.orders.view', 'customers.people.view'],
    defaultSize: 'md',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'sales', 'customers', 'table'],
    category: 'analytics',
    icon: 'users',
    supportsRefresh: true,
    respectsDashboardDateRange: true,
  },
  Widget: TopCustomersWidget,
  hydrateSettings,
  dehydrateSettings: (s) => ({ dateRangeMode: s.dateRangeMode, dateRange: s.dateRange, limit: s.limit }),
}

export default widget
