import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'

const AttentionWidget = lazyDashboardWidget(() => import('./widget.client'))

const widget: DashboardWidgetModule<Record<string, never>> = {
  metadata: {
    id: 'dashboards.attention',
    visualization: 'list',
    intent: {
      answers: ['What needs my decision right now?', 'Which orders or deals are stuck or overdue?'],
      whenToUse: 'Daily operations, exceptions, \'what should I do today\'.',
      whenNotToUse: 'Pure analytics or historical review.',
      pairsWith: ['sales.dashboard.newOrders', 'customers.dashboard.todos'],
      maxPerView: 1,
      placement: 'top',
    },
    title: 'Needs attention',
    description: 'Exceptions from your modules that need a decision, ranked by severity',
    features: ['dashboards.view'],
    defaultSize: 'full',
    defaultEnabled: true,
    defaultSettings: {},
    tags: ['analytics', 'operations'],
    category: 'analytics',
    icon: 'bell-ring',
    supportsRefresh: true,
  },
  Widget: AttentionWidget,
}

export default widget
