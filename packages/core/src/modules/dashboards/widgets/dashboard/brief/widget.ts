import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'

const BriefWidget = lazyDashboardWidget(() => import('./widget.client'))

const widget: DashboardWidgetModule<Record<string, never>> = {
  metadata: {
    id: 'dashboards.brief',
    visualization: 'text',
    intent: {
      answers: ['Give me a written summary of what needs a decision and what changed.'],
      whenToUse: 'Only when the user explicitly asks for a narrative, briefing or summary instead of charts.',
      whenNotToUse: 'Normal grid dashboards; the brief is a full-width page, not a tile.',
      alternativeTo: ['dashboards.analytics.aiInsights'],
      maxPerView: 1,
      placement: 'top',
    },
    title: 'Brief',
    description: 'A written summary of what needs a decision and what changed',
    features: ['dashboards.view', 'dashboards.insights.view'],
    defaultSize: 'full',
    defaultEnabled: false,
    defaultSettings: {},
    tags: ['analytics', 'ai'],
    category: 'analytics',
    icon: 'newspaper',
    supportsRefresh: true,
    hideCardHeader: true,
    chromelessCard: true,
    respectsDashboardDateRange: true,
  },
  Widget: BriefWidget,
}

export default widget
