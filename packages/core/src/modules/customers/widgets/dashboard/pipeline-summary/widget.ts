import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, dehydrateSettings, hydrateSettings, type PipelineSummarySettings } from './config'
const PipelineSummaryWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:pipeline-summary:widget'

const widget: DashboardWidgetModule<PipelineSummarySettings> = {
  metadata: {
    id: 'dashboards.analytics.pipelineSummary',
    visualization: 'bar',
    intent: {
      answers: ['How much deal value sits in each pipeline stage?', 'Is the sales pipeline healthy?'],
      whenToUse: 'CRM and sales-team goals about deals, forecast or pipeline.',
      whenNotToUse: 'E-commerce goals without a deals process.',
      pairsWith: ['customers.dashboard.newDeals', 'dashboards.analytics.newCustomersKpi'],
      maxPerView: 1,
      placement: 'middle',
    },
    title: 'Pipeline Summary',
    description: 'Deal value by pipeline stage',
    features: ['analytics.view', 'customers.deals.view'],
    defaultSize: 'md',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'customers', 'deals', 'chart'],
    category: 'analytics',
    icon: 'git-branch',
    supportsRefresh: true,
    respectsDashboardDateRange: true,
  },
  Widget: PipelineSummaryWidget,
  hydrateSettings,
  dehydrateSettings,
}

export default widget
