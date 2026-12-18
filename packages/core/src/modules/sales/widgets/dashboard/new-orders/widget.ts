import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSalesNewOrdersSettings, type SalesNewOrdersSettings } from './config'

const SalesNewOrdersWidget = lazyDashboardWidget(() => import('./widget.client'))

const widget: DashboardWidgetModule<SalesNewOrdersSettings> = {
  metadata: {
    id: 'sales.dashboard.newOrders',
    visualization: 'list',
    intent: {
      answers: ['Which orders just came in?'],
      whenToUse: 'Fulfillment and operations goals where individual orders matter.',
      whenNotToUse: 'When only totals matter; use the orders KPI.',
      alternativeTo: ['dashboards.analytics.ordersKpi'],
      pairsWith: ['dashboards.attention'],
      maxPerView: 1,
      placement: 'bottom',
    },
    title: 'New Orders',
    description: 'Displays recently created sales orders.',
    features: ['dashboards.view', 'sales.widgets.new-orders', 'sales.orders.view'],
    defaultSize: 'md',
    defaultEnabled: true,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['sales', 'orders'],
    category: 'sales',
    icon: 'shopping-cart',
    supportsRefresh: true,
  },
  Widget: SalesNewOrdersWidget,
  hydrateSettings: hydrateSalesNewOrdersSettings,
  dehydrateSettings: (settings) => ({
    pageSize: settings.pageSize,
    datePeriod: settings.datePeriod,
    customFrom: settings.customFrom,
    customTo: settings.customTo,
  }),
}

export default widget
