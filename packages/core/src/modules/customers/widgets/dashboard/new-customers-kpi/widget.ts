import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type NewCustomersKpiSettings } from './config'
const NewCustomersKpiWidget = lazyDashboardWidget(() => import('./widget.client'))

export const dashboardWidgetKey = 'dashboards:new-customers-kpi:widget'

const widget: DashboardWidgetModule<NewCustomersKpiSettings> = {
  metadata: {
    id: 'dashboards.analytics.newCustomersKpi',
    visualization: 'kpi',
    intent: {
      answers: ['How many new customers did we win?', 'Is customer acquisition growing?'],
      whenToUse: 'Growth, marketing and CRM overviews.',
      whenNotToUse: 'Goals that are purely about existing customer revenue or operations.',
      pairsWith: ['customers.dashboard.newCustomers', 'dashboards.analytics.pipelineSummary'],
      maxPerView: 1,
      placement: 'top',
    },
    title: 'Customer Growth',
    description: 'New customer count with period comparison',
    features: ['analytics.view', 'customers.people.view', 'customers.companies.view'],
    legacyFeatures: [['analytics.view', 'customers.people.view', 'customers.view']],
    defaultSize: 'sm',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'customers', 'kpi'],
    category: 'analytics',
    icon: 'user-plus',
    supportsRefresh: true,
    hideCardHeader: true,
    respectsDashboardDateRange: true,
  },
  Widget: NewCustomersKpiWidget,
  hydrateSettings,
  dehydrateSettings: (s) => ({ dateRangeMode: s.dateRangeMode, dateRange: s.dateRange, showComparison: s.showComparison, signalMode: s.signalMode }),
}

export default widget
