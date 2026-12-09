import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type TopProductsSettings } from './config'
const TopProductsWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:top-products:widget'

const widget: DashboardWidgetModule<TopProductsSettings> = {
  metadata: {
    id: 'dashboards.analytics.topProducts',
    visualization: 'bar',
    intent: {
      answers: ['Which products sell best?', 'What drives revenue on the product side?'],
      whenToUse: 'Merchandising, catalog and assortment goals.',
      whenNotToUse: 'Service businesses without a product catalog.',
      pairsWith: ['dashboards.analytics.topCustomers', 'dashboards.analytics.revenueKpi'],
      maxPerView: 1,
      placement: 'bottom',
    },
    title: 'Top Products',
    description: 'Top-selling products by revenue',
    features: ['analytics.view', 'sales.orders.view'],
    defaultSize: 'md',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'sales', 'products', 'chart'],
    category: 'analytics',
    icon: 'bar-chart-2',
    supportsRefresh: true,
    respectsDashboardDateRange: true,
  },
  Widget: TopProductsWidget,
  hydrateSettings,
  dehydrateSettings: (s) => ({ dateRangeMode: s.dateRangeMode, dateRange: s.dateRange, limit: s.limit, layout: s.layout }),
}

export default widget
