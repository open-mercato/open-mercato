import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type SalesByRegionSettings } from './config'
const SalesByRegionWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:sales-by-region:widget'

const widget: DashboardWidgetModule<SalesByRegionSettings> = {
  metadata: {
    id: 'dashboards.analytics.salesByRegion',
    visualization: 'bar',
    intent: {
      answers: ['Which regions buy the most?', 'How does revenue split geographically over time?'],
      whenToUse: 'Goals about geography, markets, shipping regions or expansion.',
      whenNotToUse: 'When geography is not part of the question.',
      pairsWith: ['dashboards.analytics.revenueKpi'],
      maxPerView: 1,
      placement: 'middle',
    },
    title: 'Sales by Region',
    description: 'Revenue distribution by shipping region',
    features: ['analytics.view', 'sales.orders.view'],
    defaultSize: 'md',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'sales', 'geography', 'chart'],
    category: 'analytics',
    icon: 'map-pin',
    supportsRefresh: true,
    respectsDashboardDateRange: true,
  },
  Widget: SalesByRegionWidget,
  hydrateSettings,
  dehydrateSettings: (s) => ({ dateRangeMode: s.dateRangeMode, dateRange: s.dateRange, limit: s.limit }),
}

export default widget
