import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateCustomerTodoSettings, type CustomerTodoWidgetSettings } from './config'
const CustomerTodosWidget = lazyDashboardWidget(() => import('./widget.client'))

const widget: DashboardWidgetModule<CustomerTodoWidgetSettings> = {
  metadata: {
    id: 'customers.dashboard.todos',
    visualization: 'list',
    intent: {
      answers: ['What customer tasks are due?'],
      whenToUse: 'CRM users planning their day.',
      whenNotToUse: 'Owner-level overviews.',
      pairsWith: ['customers.dashboard.nextInteractions'],
      maxPerView: 1,
      placement: 'bottom',
    },
    title: 'Customer Todos',
    description: 'Review the latest tasks linked to customers and jump directly to their records.',
    features: ['dashboards.view', 'customers.widgets.todos'],
    defaultSize: 'md',
    defaultEnabled: true,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['customers', 'activities'],
    category: 'customers',
    icon: 'check-square',
    supportsRefresh: true,
  },
  Widget: CustomerTodosWidget,
  hydrateSettings: hydrateCustomerTodoSettings,
  dehydrateSettings: (settings) => ({
    pageSize: settings.pageSize,
  }),
}

export default widget
