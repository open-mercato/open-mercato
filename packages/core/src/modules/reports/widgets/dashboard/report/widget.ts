import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import {
  DEFAULT_SETTINGS,
  dehydrateReportWidgetSettings,
  hydrateReportWidgetSettings,
  type ReportWidgetSettings,
} from './config'

const ReportDashboardWidget = lazyDashboardWidget(() => import('./widget.client'))

/**
 * Home-dashboard "Report" widget: renders a saved report or report dashboard
 * the user can view, with fixed parameter values picked in the widget
 * settings. No description, so the widget header stays compact; the body
 * heading is the artifact name with "Open report" / "Open dashboard". No `reports_embeds` row is involved; the layout item stores the
 * settings and the run routes enforce artifact and field access.
 */
const widget: DashboardWidgetModule<ReportWidgetSettings> = {
  metadata: {
    id: 'reports.dashboard.report',
    title: 'Report',
    features: ['dashboards.view', 'reports.view'],
    defaultSize: 'md',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['reports'],
    category: 'reports',
    icon: 'bar-chart',
    supportsRefresh: true,
  },
  Widget: ReportDashboardWidget,
  hydrateSettings: hydrateReportWidgetSettings,
  dehydrateSettings: dehydrateReportWidgetSettings,
}

export default widget
