import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type RevenueKpiSettings } from './config'
const RevenueKpiWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:revenue-kpi:widget'

const widget: DashboardWidgetModule<RevenueKpiSettings> = {
  metadata: {
    id: 'dashboards.analytics.revenueKpi',
    visualization: 'kpi',
    intent: {
      answers: ['How much revenue did we make in the period?', 'Is revenue up or down versus the previous period?', 'Is the latest revenue movement a real signal or normal variation?'],
      whenToUse: 'Any sales or finance overview; the first number an owner looks at.',
      whenNotToUse: 'When the goal is about counts of orders or customers rather than money.',
      pairsWith: ['dashboards.analytics.ordersKpi', 'dashboards.analytics.aovKpi', 'dashboards.analytics.revenueTrend'],
      maxPerView: 1,
      placement: 'top',
    },
    title: 'Revenue',
    description: 'Total revenue with period comparison',
    features: ['analytics.view', 'sales.orders.view'],
    defaultSize: 'sm',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'sales', 'kpi'],
    category: 'analytics',
    icon: 'dollar-sign',
    supportsRefresh: true,
    hideCardHeader: true,
    respectsDashboardDateRange: true,
  },
  Widget: RevenueKpiWidget,
  hydrateSettings,
  dehydrateSettings: (s) => ({ dateRangeMode: s.dateRangeMode, dateRange: s.dateRange, showComparison: s.showComparison, signalMode: s.signalMode }),
}

export default widget
