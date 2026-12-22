import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type RevenueTrendSettings } from './config'
const RevenueTrendWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:revenue-trend:widget'

const widget: DashboardWidgetModule<RevenueTrendSettings> = {
  metadata: {
    id: 'dashboards.analytics.revenueTrend',
    visualization: 'line',
    intent: {
      answers: ['How did revenue develop over time?', 'When did revenue change and is it seasonal?'],
      whenToUse: 'Whenever the goal mentions trend, over time, history, seasonality or comparing periods.',
      whenNotToUse: 'When the user only needs the current number; the revenue KPI already carries a sparkline.',
      alternativeTo: ['dashboards.analytics.revenueKpi'],
      pairsWith: ['dashboards.analytics.revenueKpi'],
      maxPerView: 1,
      placement: 'middle',
    },
    title: 'Revenue Trend',
    description: 'Revenue over time with customizable granularity',
    features: ['analytics.view', 'sales.orders.view'],
    defaultSize: 'lg',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'sales', 'chart'],
    category: 'analytics',
    icon: 'line-chart',
    supportsRefresh: true,
    respectsDashboardDateRange: true,
  },
  Widget: RevenueTrendWidget,
  hydrateSettings,
  dehydrateSettings: (s) => ({ dateRangeMode: s.dateRangeMode, dateRange: s.dateRange, granularity: s.granularity, showArea: s.showArea }),
}

export default widget
