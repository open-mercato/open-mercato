import { randomUUID } from 'node:crypto'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import {
  getAnalyticsModuleConfigs,
  type AnalyticsStarterView,
  type AnalyticsStarterViewBlock,
} from '@open-mercato/shared/modules/analytics'
import type { DashboardLayoutItem, DashboardWidgetSize } from '@open-mercato/shared/modules/dashboard/widgets'
import type { DashboardLayoutPreset, DashboardLayoutState } from './layoutState'

const DEFAULT_SIZE: DashboardWidgetSize = 'md'
const MIN_BLOCKS = 3

type Translate = (key: string, fallback?: string) => string

export type StarterViewAccess = {
  allowedWidgetIds: ReadonlySet<string>
  grantedFeatures: readonly string[]
}

/** Starter views declared by the enabled modules, in registration order. */
export function listStarterViews(): AnalyticsStarterView[] {
  return getAnalyticsModuleConfigs().flatMap((config) => config.starterViews ?? [])
}

function visibleBlocks(view: AnalyticsStarterView, access: StarterViewAccess): AnalyticsStarterViewBlock[] {
  return view.blocks.filter((block) => {
    if (!access.allowedWidgetIds.has(block.widgetId)) return false
    if (!block.dataFeatures) return true
    return authorizeFeatures(block.dataFeatures, { grantedFeatures: [...access.grantedFeatures] })
  })
}

/**
 * Whether the caller gets a starter view: they must see at least one of the blocks it exists for
 * and enough blocks for the view to be worth opening first.
 */
export function canSeeStarterView(view: AnalyticsStarterView, access: StarterViewAccess): boolean {
  const blocks = visibleBlocks(view, access)
  return blocks.length >= MIN_BLOCKS && blocks.some((block) => block.primary)
}

/** The starter view as a saved view of the caller, built from the blocks they may see. */
export function buildStarterView(
  view: AnalyticsStarterView,
  access: StarterViewAccess,
  translate: Translate,
): DashboardLayoutPreset | null {
  if (!canSeeStarterView(view, access)) return null
  const items: DashboardLayoutItem[] = visibleBlocks(view, access).map((block, index) => ({
    id: randomUUID(),
    widgetId: block.widgetId,
    order: index,
    priority: index,
    size: block.size,
    ...(block.settings
      ? { settings: { ...block.settings, ...(block.titleKey ? { title: translate(block.titleKey, block.titleFallback) } : {}) } }
      : {}),
    ...(block.query ? { query: block.query } : {}),
  }))
  return {
    id: randomUUID(),
    name: translate(view.nameKey, view.nameFallback),
    items,
  }
}

export type DefaultViewWidget = {
  id: string
  defaultEnabled: boolean
  defaultSize?: DashboardWidgetSize | null
  defaultSettings?: unknown
}

function withSortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withSortedKeys)
  if (typeof value !== 'object' || value === null) return value
  const source = value as Record<string, unknown>
  return Object.fromEntries(Object.keys(source).sort((left, right) => left.localeCompare(right)).map((key) => [key, withSortedKeys(source[key])]))
}

/** Compares stored settings with a widget's defaults; the database returns object keys in its own order. */
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(withSortedKeys(left ?? null)) === JSON.stringify(withSortedKeys(right ?? null))
}

/**
 * Whether a stored layout is still what the dashboard created on its own: no default view chosen,
 * at most one view, and in it only the default widgets as they were placed (each once, default
 * size and settings, no height, accent or data query). Anything else is the user's own work.
 */
export function isUntouchedLayout(state: DashboardLayoutState, widgets: readonly DefaultViewWidget[]): boolean {
  if (state.homeDefault) return false
  const presets = state.presets ?? []
  if (presets.length > 1) return false
  const items = presets.length === 1 ? presets[0].items : state.items
  const defaults = new Map(widgets.filter((widget) => widget.defaultEnabled).map((widget) => [widget.id, widget]))
  const seen = new Set<string>()
  return items.every((item) => {
    const widget = defaults.get(item.widgetId)
    if (!widget || seen.has(item.widgetId)) return false
    seen.add(item.widgetId)
    if ((item.size ?? DEFAULT_SIZE) !== (widget.defaultSize ?? DEFAULT_SIZE)) return false
    if (item.height || item.accent || item.query) return false
    return sameJson(item.settings, widget.defaultSettings)
  })
}

function withConsidered(state: DashboardLayoutState, viewIds: readonly string[]): string[] {
  return [...new Set([...(state.starterViews ?? []), ...viewIds])]
}

/** Records that starter views were considered, so a layout is never offered them a second time. */
export function markStarterViewsConsidered(state: DashboardLayoutState, viewIds: readonly string[]): DashboardLayoutState {
  return { ...state, starterViews: withConsidered(state, viewIds) }
}

/**
 * Puts a starter view first and makes it the view that opens. The view the layout already had stays
 * as the next saved view: it was never changed, which does not mean it is not used.
 */
export function applyStarterView(
  state: DashboardLayoutState,
  view: DashboardLayoutPreset,
  consideredViewIds: readonly string[],
  previousViewName: string,
): DashboardLayoutState {
  const storedView = state.presets?.[0]
  const previousView: DashboardLayoutPreset | null = storedView
    ?? (state.items.length > 0
      ? {
          id: randomUUID(),
          name: previousViewName,
          items: state.items,
          ...(state.preferences?.dateRange ? { preferences: { dateRange: state.preferences.dateRange } } : {}),
        }
      : null)
  const personalFilters = state.preferences?.viewFilters
  return {
    items: view.items,
    ...(personalFilters ? { preferences: { viewFilters: personalFilters } } : {}),
    presets: previousView ? [view, previousView] : [view],
    activePresetId: view.id,
    homeDefault: view.id,
    starterViews: withConsidered(state, consideredViewIds),
  }
}
