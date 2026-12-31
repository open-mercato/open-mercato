import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import {
  DEFAULT_DASHBOARD_WIDGET_SETTINGS,
  dehydrateDashboardWidgetSettings,
  hydrateDashboardWidgetSettings,
  type DashboardWidgetSettings,
} from './config'

const ReportDashboardHomeWidget = lazyDashboardWidget(() => import('./widget.client'))

/**
 * Home-dashboard "Report dashboard" widget (reports review feedback round 2,
 * #14): renders a saved report dashboard with its own grid layout, picked by
 * the widget's measured width, so tiles sit side by side. Wide by default; the
 * settings list dashboards only. The "Report" widget still accepts both
 * artifact types, so one report and one dashboard can share the home screen.
 */
const widget: DashboardWidgetModule<DashboardWidgetSettings> = {
  metadata: {
    id: 'reports.dashboard.dashboard',
    title: 'Report dashboard',
    features: ['dashboards.view', 'reports.view'],
    defaultSize: 'lg',
    defaultEnabled: false,
    defaultSettings: DEFAULT_DASHBOARD_WIDGET_SETTINGS,
    tags: ['reports'],
    category: 'reports',
    icon: 'grid-3x3',
    supportsRefresh: true,
  },
  Widget: ReportDashboardHomeWidget,
  hydrateSettings: hydrateDashboardWidgetSettings,
  dehydrateSettings: dehydrateDashboardWidgetSettings,
}

export default widget
