import { randomUUID } from 'node:crypto'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type {
  DashboardBlockQuery,
  DashboardLayoutItem,
  DashboardWidgetSize,
} from '@open-mercato/shared/modules/dashboard/widgets'
import { CLOSED_DEAL_STATUS_LIST } from '@open-mercato/core/modules/customers/lib/dealStatus'
import type { DashboardLayoutPreset, DashboardLayoutState } from './layoutState'

/** Marker stored in `starterViews` once the CRM view was considered for a layout. */
export const CRM_DEFAULT_VIEW_KEY = 'crm'

const DEALS = 'customers:deals'
const CUSTOM_METRIC = 'dashboards.analytics.customMetric'
const DEALS_DATA_FEATURES = ['analytics.view', 'customers.deals.view']
const DEFAULT_SIZE: DashboardWidgetSize = 'md'
const MIN_BLOCKS = 3

type Translate = (key: string, fallback?: string) => string

type DefaultViewBlock = {
  widgetId: string
  size: DashboardWidgetSize
  /** Features the block's data needs on top of the widget's own access. */
  dataFeatures?: string[]
  readsDeals?: boolean
  title?: { key: string; fallback: string }
  settings?: Record<string, unknown>
  query?: DashboardBlockQuery
}

const OPEN_DEALS_QUERY: DashboardBlockQuery = {
  entityType: DEALS,
  filters: [
    { filterId: 'closureOutcome', operator: 'in', values: [], includeEmpty: true },
    { filterId: 'status', operator: 'not_in', values: [...CLOSED_DEAL_STATUS_LIST] },
  ],
}

const WON_DEALS_QUERY: DashboardBlockQuery = {
  entityType: DEALS,
  filters: [{ filterId: 'closureOutcome', operator: 'in', values: ['won'] }],
}

const dealsMetric = (settings: Record<string, unknown>) => ({
  entityType: DEALS,
  dateRangeMode: 'global',
  ...settings,
})

const CRM_BLOCKS: DefaultViewBlock[] = [
  {
    widgetId: CUSTOM_METRIC,
    size: 'sm',
    dataFeatures: DEALS_DATA_FEATURES,
    readsDeals: true,
    title: { key: 'dashboards.defaultViews.crm.openPipeline', fallback: 'Open pipeline' },
    settings: dealsMetric({ metricField: 'valueAmount', aggregate: 'sum', visualization: 'kpi' }),
    query: OPEN_DEALS_QUERY,
  },
  {
    widgetId: CUSTOM_METRIC,
    size: 'sm',
    dataFeatures: DEALS_DATA_FEATURES,
    readsDeals: true,
    title: { key: 'dashboards.defaultViews.crm.dealsCreated', fallback: 'Deals created' },
    settings: dealsMetric({ metricField: 'id', aggregate: 'count', visualization: 'kpi' }),
  },
  {
    widgetId: CUSTOM_METRIC,
    size: 'sm',
    dataFeatures: DEALS_DATA_FEATURES,
    readsDeals: true,
    title: { key: 'dashboards.defaultViews.crm.wonDeals', fallback: 'Won deals' },
    settings: dealsMetric({ metricField: 'valueAmount', aggregate: 'sum', visualization: 'kpi' }),
    query: WON_DEALS_QUERY,
  },
  { widgetId: 'dashboards.analytics.newCustomersKpi', size: 'sm' },
  { widgetId: 'dashboards.analytics.pipelineSummary', size: 'md', dataFeatures: DEALS_DATA_FEATURES, readsDeals: true },
  {
    widgetId: CUSTOM_METRIC,
    size: 'md',
    dataFeatures: DEALS_DATA_FEATURES,
    readsDeals: true,
    title: { key: 'dashboards.defaultViews.crm.dealsByOwner', fallback: 'Deals by owner' },
    settings: dealsMetric({ metricField: 'id', aggregate: 'count', groupByField: 'ownerUserId', visualization: 'breakdown', limit: 10 }),
  },
  { widgetId: 'customers.dashboard.nextInteractions', size: 'md' },
  { widgetId: 'customers.dashboard.todos', size: 'md' },
  { widgetId: 'customers.dashboard.newDeals', size: 'md' },
  { widgetId: 'dashboards.attention', size: 'md' },
]

export type DefaultViewAccess = {
  allowedWidgetIds: ReadonlySet<string>
  grantedFeatures: readonly string[]
}

function visibleCrmBlocks(access: DefaultViewAccess): DefaultViewBlock[] {
  return CRM_BLOCKS.filter((block) => {
    if (!access.allowedWidgetIds.has(block.widgetId)) return false
    if (!block.dataFeatures) return true
    return authorizeFeatures(block.dataFeatures, { grantedFeatures: [...access.grantedFeatures] })
  })
}

/**
 * Whether the caller gets the CRM view: they must see at least one block that reads deals and
 * enough blocks for the view to be worth opening first.
 */
export function canSeeCrmDefaultView(access: DefaultViewAccess): boolean {
  const blocks = visibleCrmBlocks(access)
  return blocks.length >= MIN_BLOCKS && blocks.some((block) => block.readsDeals)
}

/** The CRM view as a saved view of the caller, built from the blocks they may see. */
export function buildCrmDefaultView(access: DefaultViewAccess, translate: Translate): DashboardLayoutPreset | null {
  if (!canSeeCrmDefaultView(access)) return null
  const items: DashboardLayoutItem[] = visibleCrmBlocks(access).map((block, index) => ({
    id: randomUUID(),
    widgetId: block.widgetId,
    order: index,
    priority: index,
    size: block.size,
    ...(block.settings
      ? { settings: { ...block.settings, ...(block.title ? { title: translate(block.title.key, block.title.fallback) } : {}) } }
      : {}),
    ...(block.query ? { query: block.query } : {}),
  }))
  return {
    id: randomUUID(),
    name: translate('dashboards.defaultViews.crm.name', 'CRM'),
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
  return Object.fromEntries(Object.keys(source).sort().map((key) => [key, withSortedKeys(source[key])]))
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

function withStarterView(state: DashboardLayoutState): string[] {
  return [...new Set([...(state.starterViews ?? []), CRM_DEFAULT_VIEW_KEY])]
}

/** Records that the CRM view was considered, so a layout is never offered it a second time. */
export function markCrmDefaultViewConsidered(state: DashboardLayoutState): DashboardLayoutState {
  return { ...state, starterViews: withStarterView(state) }
}

/**
 * Puts the CRM view first and makes it the view that opens. The view the layout already had stays
 * as the next saved view: it was never changed, which does not mean it is not used.
 */
export function applyCrmDefaultView(
  state: DashboardLayoutState,
  view: DashboardLayoutPreset,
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
    starterViews: withStarterView(state),
  }
}
