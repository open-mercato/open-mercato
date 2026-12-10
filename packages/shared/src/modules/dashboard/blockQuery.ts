import type {
  DashboardBlockFilter,
  DashboardBlockQuery,
  DashboardDeclaredFilter,
  DashboardDeclaredFilterValue,
  DashboardGroupSort,
  DashboardViewFilter,
} from './widgets'

export const MAX_BLOCK_FILTERS = 5
export const MAX_VIEW_FILTERS = 5
export const MAX_STORED_FILTER_VALUES = 50
/** How many views one user can keep a personal filter set for; the oldest sets are dropped beyond it. */
export const MAX_PERSONAL_VIEW_FILTER_SETS = 24
const MAX_ID_LENGTH = 120
const MAX_VALUE_LENGTH = 200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
}

function isFilterValue(value: unknown): value is DashboardDeclaredFilterValue {
  if (typeof value === 'string') return value.length <= MAX_VALUE_LENGTH
  if (typeof value === 'number') return Number.isFinite(value)
  return typeof value === 'boolean'
}

/** Reads the operator, values and empty flag of a stored filter; `null` when the shape is not usable. */
export function normalizeDeclaredFilter(raw: unknown): DashboardDeclaredFilter | null {
  if (!isRecord(raw)) return null
  if (raw.operator !== 'in' && raw.operator !== 'not_in') return null
  if (!Array.isArray(raw.values)) return null
  const values = [...new Set(raw.values.filter(isFilterValue))].slice(0, MAX_STORED_FILTER_VALUES)
  const includeEmpty = raw.includeEmpty === true
  if (values.length === 0 && !includeEmpty) return null
  return { operator: raw.operator, values, ...(includeEmpty ? { includeEmpty } : {}) }
}

function normalizeBlockFilters(raw: unknown): DashboardBlockFilter[] {
  if (!Array.isArray(raw)) return []
  const filters: DashboardBlockFilter[] = []
  for (const entry of raw) {
    if (filters.length >= MAX_BLOCK_FILTERS) break
    const declared = normalizeDeclaredFilter(entry)
    if (!declared || !isRecord(entry) || !isId(entry.filterId)) continue
    filters.push({ filterId: entry.filterId, ...declared })
  }
  return filters
}

function normalizeSort(raw: unknown): DashboardGroupSort | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.by !== 'value' && raw.by !== 'label') return undefined
  if (raw.direction !== 'asc' && raw.direction !== 'desc') return undefined
  return { by: raw.by, direction: raw.direction }
}

/**
 * Reads a stored block query. Malformed members are dropped; a query that names no entity, or that
 * narrows, orders and dates nothing, reads as absent so a layout item never carries an empty one.
 */
export function normalizeBlockQuery(raw: unknown): DashboardBlockQuery | undefined {
  if (!isRecord(raw) || !isId(raw.entityType)) return undefined
  const filters = normalizeBlockFilters(raw.filters)
  const sort = normalizeSort(raw.sort)
  const dateField = isId(raw.dateField) ? raw.dateField : undefined
  if (filters.length === 0 && !sort && !dateField) return undefined
  return {
    entityType: raw.entityType,
    ...(filters.length > 0 ? { filters } : {}),
    ...(dateField ? { dateField } : {}),
    ...(sort ? { sort } : {}),
  }
}

/**
 * Reads the stored filters of a dashboard view: one filter per dimension, malformed entries dropped,
 * at most `MAX_VIEW_FILTERS`.
 */
export function normalizeViewFilters(raw: unknown): DashboardViewFilter[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const filters: DashboardViewFilter[] = []
  for (const entry of raw) {
    if (filters.length >= MAX_VIEW_FILTERS) break
    const declared = normalizeDeclaredFilter(entry)
    if (!declared || !isRecord(entry) || !isId(entry.dimension) || seen.has(entry.dimension)) continue
    seen.add(entry.dimension)
    filters.push({ dimension: entry.dimension, ...declared })
  }
  return filters
}

/**
 * Reads the personal filter sets a user keeps for views, keyed by view id. An empty set is kept: it
 * means the user cleared the filters of that view. The most recently added sets win beyond the cap.
 */
export function normalizePersonalViewFilters(raw: unknown): Record<string, DashboardViewFilter[]> | undefined {
  if (!isRecord(raw)) return undefined
  const entries = Object.entries(raw).filter(([viewId, value]) => isId(viewId) && Array.isArray(value))
  if (entries.length === 0) return undefined
  const kept = entries.slice(-MAX_PERSONAL_VIEW_FILTER_SETS)
  return Object.fromEntries(kept.map(([viewId, value]) => [viewId, normalizeViewFilters(value)]))
}

