import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSalesNewQuotesSettings, type SalesNewQuotesSettings } from './config'

const SalesNewQuotesWidget = lazyDashboardWidget(() => import('./widget.client'))

const widget: DashboardWidgetModule<SalesNewQuotesSettings> = {
  metadata: {
    id: 'sales.dashboard.newQuotes',
    visualization: 'list',
    intent: {
      answers: ['Which quotes are open or recent?'],
      whenToUse: 'B2B sales goals with a quoting process.',
      whenNotToUse: 'Retail goals without quotes.',
      maxPerView: 1,
      placement: 'bottom',
    },
    title: 'New Quotes',
    description: 'Displays recently created sales quotes.',
    features: ['dashboards.view', 'sales.widgets.new-quotes', 'sales.quotes.view'],
    defaultSize: 'md',
    defaultEnabled: true,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['sales', 'quotes'],
    category: 'sales',
    icon: 'file-text',
    supportsRefresh: true,
  },
  Widget: SalesNewQuotesWidget,
  hydrateSettings: hydrateSalesNewQuotesSettings,
  dehydrateSettings: (settings) => ({
    pageSize: settings.pageSize,
    datePeriod: settings.datePeriod,
    customFrom: settings.customFrom,
    customTo: settings.customTo,
  }),
}

export default widget
