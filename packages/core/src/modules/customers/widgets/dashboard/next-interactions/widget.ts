import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import {
  DEFAULT_SETTINGS,
  hydrateNextInteractionsSettings,
  type CustomerNextInteractionsSettings,
} from './config'
const CustomerNextInteractionsWidget = lazyDashboardWidget(() => import('./widget.client'))

const widget: DashboardWidgetModule<CustomerNextInteractionsSettings> = {
  metadata: {
    id: 'customers.dashboard.nextInteractions',
    visualization: 'list',
    intent: {
      answers: ['Which customer meetings, calls or follow-ups are coming up?'],
      whenToUse: 'Account management and sales planning.',
      whenNotToUse: 'Operations or finance goals.',
      pairsWith: ['customers.dashboard.todos'],
      maxPerView: 1,
      placement: 'bottom',
    },
    title: 'Next Customer Interactions',
    description: 'See the customers with the next interactions scheduled to stay proactive.',
    features: ['dashboards.view', 'customers.widgets.next-interactions'],
    defaultSize: 'md',
    defaultEnabled: true,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['customers', 'activities'],
    category: 'customers',
    icon: 'calendar',
    supportsRefresh: true,
  },
  Widget: CustomerNextInteractionsWidget,
  hydrateSettings: hydrateNextInteractionsSettings,
  dehydrateSettings: (settings) => ({
    pageSize: settings.pageSize,
    includePast: settings.includePast,
  }),
}

export default widget
