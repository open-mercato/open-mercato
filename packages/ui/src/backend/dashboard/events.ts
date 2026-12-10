export const DASHBOARD_PIN_WIDGET_EVENT = 'om:dashboard:pin-widget'

export type DashboardPinWidgetDetail = {
  widgetId: string
  settings?: unknown
}

export function requestDashboardWidgetPin(detail: DashboardPinWidgetDetail): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<DashboardPinWidgetDetail>(DASHBOARD_PIN_WIDGET_EVENT, { detail }))
}

/** Widget that renders the written daily brief; the home shows a Grid/Brief switch only when it is available. */
export const DASHBOARD_BRIEF_WIDGET_ID = 'dashboards.brief'

/** Widget that renders a saved generative canvas inside the grid. */
export const DASHBOARD_GENERATED_WIDGET_ID = 'dashboards.generated'

export type DashboardHomeMode = 'grid' | 'brief'

export const DASHBOARD_SAVE_GENERATED_VIEW_EVENT = 'om:dashboard:save-generated-view'

export type DashboardSaveGeneratedViewDetail = {
  name: string
  goal: string
  spec: unknown
}

/** Asks the dashboard screen to persist a generated canvas as a named view holding one `dashboards.generated` widget. */
export function requestDashboardSaveGeneratedView(detail: DashboardSaveGeneratedViewDetail): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<DashboardSaveGeneratedViewDetail>(DASHBOARD_SAVE_GENERATED_VIEW_EVENT, { detail }))
}
