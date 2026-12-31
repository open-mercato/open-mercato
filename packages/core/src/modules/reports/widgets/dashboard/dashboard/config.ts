import { hydrateReportWidgetSettings, type ReportWidgetSettings } from '../report/config'

/** Settings of the "Report dashboard" widget: the "Report" widget's settings, always for a dashboard. */
export type DashboardWidgetSettings = ReportWidgetSettings & { artifactType: 'dashboard' }

export const DEFAULT_DASHBOARD_WIDGET_SETTINGS: DashboardWidgetSettings = {
  artifactType: 'dashboard',
  artifactId: null,
  params: {},
  title: '',
}

export function hydrateDashboardWidgetSettings(raw: unknown): DashboardWidgetSettings {
  return { ...hydrateReportWidgetSettings(raw), artifactType: 'dashboard' }
}

export function dehydrateDashboardWidgetSettings(settings: DashboardWidgetSettings): DashboardWidgetSettings {
  return hydrateDashboardWidgetSettings(settings)
}

/** Row height (px) of the dashboard grid inside the home widget. */
export const HOME_DASHBOARD_ROW_HEIGHT = 56
