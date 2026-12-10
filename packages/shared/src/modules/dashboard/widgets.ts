import React, { type ComponentType } from 'react'
import { createLogger } from '../../lib/logger'

const logger = createLogger('dashboard').child({ component: 'widgets' })

export type DashboardWidgetSize = 'sm' | 'md' | 'lg' | 'full'

/** Minimum card height step; absent means auto (natural content height). */
export type DashboardWidgetHeight = 'sm' | 'md' | 'lg'

export type DashboardWidgetAccent = 'neutral' | 'info' | 'success' | 'warning' | 'error' | 'brand'

export type DashboardDateRangeCompare = 'previous_period' | 'previous_year' | 'none'

export type DashboardDateRangePreset =
  | 'today'
  | 'yesterday'
  | 'this_week'
  | 'last_week'
  | 'this_month'
  | 'last_month'
  | 'this_quarter'
  | 'last_quarter'
  | 'this_year'
  | 'last_year'
  | 'last_7_days'
  | 'last_30_days'
  | 'last_90_days'
  | 'custom'

export type DashboardGlobalDateRange = {
  preset: DashboardDateRangePreset
  from: string
  to: string
  compare: DashboardDateRangeCompare
}

export type DashboardWidgetVisualization = 'kpi' | 'line' | 'bar' | 'donut' | 'table' | 'list' | 'text'

export type DashboardWidgetPlacement = 'top' | 'middle' | 'bottom'

/**
 * Machine-readable purpose of a widget: what it is for, when to use it, when not to, and how it
 * composes with others. Read by the dashboard composer when it assembles a view from a stated
 * goal, so the knowledge lives next to the component instead of in a human's head.
 */
export type DashboardWidgetIntent = {
  /** Goals or questions the widget answers, as plain sentences. */
  answers: string[]
  whenToUse?: string
  whenNotToUse?: string
  /** Widgets that answer a similar question differently; pick one of them, not both. */
  alternativeTo?: string[]
  /** Widgets this one is strongest next to. */
  pairsWith?: string[]
  /** How many instances one view may hold. */
  maxPerView?: number
  /** Vertical band the widget belongs to: glanceable numbers top, detail and lists bottom. */
  placement?: DashboardWidgetPlacement
}

export type DashboardWidgetMetadata = {
  id: string
  title: string
  description?: string
  subtitle?: string
  features?: string[]
  /** @deprecated Scoped alternatives for existing grants. Migrate to features. earliest-removal=0.13.0 */
  legacyFeatures?: string[][]
  defaultSize?: DashboardWidgetSize
  defaultSettings?: unknown
  defaultEnabled?: boolean
  tags?: string[]
  category?: string
  icon?: string
  supportsRefresh?: boolean
  /** Skip the generic card title/description in view mode; the widget body carries its own identity. */
  hideCardHeader?: boolean
  /** Drop the card border/background in view mode; the widget body renders its own surface. */
  chromelessCard?: boolean
  respectsDashboardDateRange?: boolean
  supportsMultipleInstances?: boolean
  /** What the widget shows, so pickers can render a matching thumbnail. */
  visualization?: DashboardWidgetVisualization
  intent?: DashboardWidgetIntent
}

export type DashboardDeclaredFilterValue = string | number | boolean

/**
 * A filter over one declared analytics filter field. The selected set is `values` plus, with
 * `includeEmpty`, the empty value; `in` keeps rows inside the set and `not_in` rows outside it.
 */
export type DashboardDeclaredFilter = {
  operator: 'in' | 'not_in'
  values: DashboardDeclaredFilterValue[]
  includeEmpty?: boolean
}

/** A block filter names a filter field of the block's entity by its id. */
export type DashboardBlockFilter = DashboardDeclaredFilter & { filterId: string }

/** A view filter names a dimension: a shared one, or `<entityId>.<filterId>` for a field of one entity. */
export type DashboardViewFilter = DashboardDeclaredFilter & { dimension: string }

export type DashboardGroupSort = {
  by: 'value' | 'label'
  direction: 'asc' | 'desc'
}

/** How one block narrows and orders its own data, on top of the dashboard date range. */
export type DashboardBlockQuery = {
  /** Analytics entity the filters and the date field belong to. */
  entityType: string
  filters?: DashboardBlockFilter[]
  /** Analytics date field the block counts by; absent means the date the block asks for itself. */
  dateField?: string
  sort?: DashboardGroupSort
}

export type DashboardLayoutItem = {
  id: string
  widgetId: string
  order: number
  priority?: number
  size?: DashboardWidgetSize
  height?: DashboardWidgetHeight
  accent?: DashboardWidgetAccent
  settings?: unknown
  query?: DashboardBlockQuery
}

export type DashboardWidgetRenderMode = 'view' | 'settings'

export type DashboardWidgetRenderContext = {
  userId: string
  tenantId?: string | null
  organizationId?: string | null
  userName?: string | null
  userEmail?: string | null
  userLabel?: string | null
  dateRange?: DashboardGlobalDateRange
  /** True while the dashboard is in customize mode; lets widgets surface configuration hints only there. */
  editing?: boolean
}

export type DashboardWidgetComponentProps<TSettings = unknown> = {
  mode: DashboardWidgetRenderMode
  layout: DashboardLayoutItem
  settings: TSettings
  context: DashboardWidgetRenderContext
  onSettingsChange: (next: TSettings) => void
  refreshToken: number
  onRefreshStateChange?: (refreshing: boolean) => void
}

export type DashboardWidgetSetupProps<TSettings = unknown> = {
  open: boolean
  initialSettings: TSettings
  context: DashboardWidgetRenderContext
  onComplete: (settings: TSettings) => void
  onCancel: () => void
}

export type DashboardWidgetModule<TSettings = unknown> = {
  metadata: DashboardWidgetMetadata
  Widget: ComponentType<DashboardWidgetComponentProps<TSettings>>
  hydrateSettings?: (raw: unknown) => TSettings
  dehydrateSettings?: (settings: TSettings) => unknown
  /**
   * Optional guided setup surface. When present, the dashboard shell opens this
   * instead of appending the widget with defaults, and reuses it for editing.
   * Additive/optional — widgets without a wizard keep the inline settings panel.
   */
  SetupWizard?: ComponentType<DashboardWidgetSetupProps<TSettings>>
}

export type DashboardWidgetRenderProps<TSettings = unknown> = DashboardWidgetComponentProps<TSettings>

type DashboardWidgetLoader<TSettings> = () => Promise<
  | { default: ComponentType<DashboardWidgetComponentProps<TSettings>> }
  | ComponentType<DashboardWidgetComponentProps<TSettings>>
>

export function lazyDashboardWidget<TSettings>(
  loader: DashboardWidgetLoader<TSettings>,
): ComponentType<DashboardWidgetComponentProps<TSettings>> {
  let cached: ComponentType<DashboardWidgetComponentProps<TSettings>> | null = null
  let pending: Promise<void> | null = null

  const load = () => {
    if (cached) return Promise.resolve()
    if (!pending) {
      pending = loader()
        .then((mod) => {
          cached = (mod as { default?: ComponentType<DashboardWidgetComponentProps<TSettings>> }).default ??
            (mod as ComponentType<DashboardWidgetComponentProps<TSettings>>)
        })
        .catch((err) => {
          pending = null
          throw err
        })
    }
    return pending
  }

  const LazyWidget: ComponentType<DashboardWidgetComponentProps<TSettings>> = (props) => {
    const [, setTick] = React.useState(0)
    React.useEffect(() => {
      let cancelled = false
      void load()
        .then(() => {
          if (!cancelled) setTick((value) => value + 1)
        })
        .catch((err) => {
          if (!cancelled) {
            try {
              logger.error('Failed to load dashboard widget component', { err })
            } catch {}
            setTick((value) => value + 1)
          }
        })
      return () => {
        cancelled = true
      }
    }, [])
    if (!cached) return null
    return React.createElement(cached, props)
  }

  return LazyWidget
}
