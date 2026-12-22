import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type AovKpiSettings } from './config'
const AovKpiWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:aov-kpi:widget'

const widget: DashboardWidgetModule<AovKpiSettings> = {
  metadata: {
    id: 'dashboards.analytics.aovKpi',
    visualization: 'kpi',
    intent: {
      answers: ['What is the average order value?', 'Are customers spending more or less per order?'],
      whenToUse: 'When pricing, bundles, upsell or basket size matter.',
      whenNotToUse: 'Low-volume businesses with a handful of orders per month; the average is noise there.',
      pairsWith: ['dashboards.analytics.revenueKpi', 'dashboards.analytics.ordersKpi'],
      maxPerView: 1,
      placement: 'top',
    },
    title: 'Average Order Value',
    description: 'Average order value with period comparison',
    features: ['analytics.view', 'sales.orders.view'],
    defaultSize: 'sm',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'sales', 'kpi'],
    category: 'analytics',
    icon: 'trending-up',
    supportsRefresh: true,
    hideCardHeader: true,
    respectsDashboardDateRange: true,
  },
  Widget: AovKpiWidget,
  hydrateSettings,
  dehydrateSettings: (s) => ({ dateRangeMode: s.dateRangeMode, dateRange: s.dateRange, showComparison: s.showComparison, signalMode: s.signalMode }),
}

export default widget
