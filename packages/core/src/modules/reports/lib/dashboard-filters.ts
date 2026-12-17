import type { FilterExpr, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { dashboardFiltersSchema, type DashboardFilterInput, type DashboardFiltersInput } from '../data/validators'
import { isDateRangeToken, resolveDateRange } from './date-ranges'

/**
 * Dashboard filters (spec 5 §3): a dashboard declares up to five filters and
 * maps each to a field of every tile's dataset. At run time a mapped filter
 * with a selection becomes one AND condition appended to the tile's
 * definition; an unmapped tile ignores it.
 */

export const EMPTY_DASHBOARD_FILTERS: DashboardFiltersInput = { filters: [], mappings: {} }

/** Parse stored `filters_json`; invalid or missing data reads as "no filters". */
export function parseDashboardFilters(raw: unknown): DashboardFiltersInput {
  if (raw === null || raw === undefined) return EMPTY_DASHBOARD_FILTERS
  const parsed = dashboardFiltersSchema.safeParse(raw)
  return parsed.success ? parsed.data : EMPTY_DASHBOARD_FILTERS
}

function isBlank(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  return false
}

/**
 * Condition for one filter selection on `field`, or `null` when nothing is
 * selected. `single` → `eq`; `multi` → `in`; `date_range` accepts a token
 * (`'last_30_days'`), `{ token, from?, to? }` or `{ from, to }` and becomes
 * an inclusive `gte` + `lte` pair.
 */
export function filterSelectionExpr(
  filter: Pick<DashboardFilterInput, 'mode'>,
  field: string,
  value: unknown,
  now: Date = new Date(),
): FilterExpr | null {
  if (isBlank(value)) return null
  if (filter.mode === 'single') {
    const single = Array.isArray(value) ? value[0] : value
    if (isBlank(single) || typeof single === 'object') return null
    return { kind: 'literal', field, op: 'eq', value: single }
  }
  if (filter.mode === 'multi') {
    const list = (Array.isArray(value) ? value : [value]).filter((entry) => !isBlank(entry) && typeof entry !== 'object')
    if (!list.length) return null
    return { kind: 'literal', field, op: 'in', value: list.slice(0, 200) }
  }
  const range = readDateRangeSelection(value, now)
  if (!range) return null
  return {
    kind: 'group',
    op: 'and',
    children: [
      { kind: 'literal', field, op: 'gte', value: range.from },
      { kind: 'literal', field, op: 'lte', value: range.to },
    ],
  }
}

function readDateRangeSelection(value: unknown, now: Date): { from: string; to: string } | null {
  try {
    if (isDateRangeToken(value) && value !== 'custom') return resolveDateRange(value, now)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    const from = typeof record.from === 'string' && record.from ? record.from : undefined
    const to = typeof record.to === 'string' && record.to ? record.to : undefined
    if (isDateRangeToken(record.token)) {
      if (record.token !== 'custom') return resolveDateRange(record.token, now)
      return from && to ? resolveDateRange('custom', now, { from, to }) : null
    }
    if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) return null
    return { from, to }
  } catch {
    return null
  }
}

function describeFilterValue(filter: DashboardFilterInput, value: unknown, now: Date): string | null {
  if (filter.mode === 'date_range') {
    const range = readDateRangeSelection(value, now)
    return range ? `${range.from.slice(0, 10)} - ${range.to.slice(0, 10)}` : null
  }
  const labels = new Map<string, string>()
  if (filter.source.type === 'static') {
    for (const option of filter.source.options) labels.set(String(option.value), option.label || String(option.value))
  }
  const parts = (Array.isArray(value) ? value : [value])
    .filter((item) => !isBlank(item))
    .map((item) => labels.get(String(item)) ?? (typeof item === 'object' ? JSON.stringify(item) : String(item)))
  return parts.length ? parts.join(', ') : null
}

/**
 * The filter-bar selection as printable lines (`label: value`), in the bar's order; filters
 * without a value (and no default) are left out. Static options print their labels.
 */
export function describeFilterSelection(
  config: DashboardFiltersInput,
  selection: Record<string, unknown> | undefined,
  now: Date = new Date(),
): Array<{ label: string; value: string }> {
  const values = effectiveFilterValues(config.filters, selection)
  const out: Array<{ label: string; value: string }> = []
  for (const filter of config.filters) {
    if (!(filter.id in values)) continue
    const value = describeFilterValue(filter, values[filter.id], now)
    if (value) out.push({ label: filter.label, value })
  }
  return out
}

/** Selected values for every filter: explicit selection first, then the filter default. */
export function effectiveFilterValues(
  filters: readonly DashboardFilterInput[],
  selection: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const filter of filters) {
    const explicit = selection && Object.prototype.hasOwnProperty.call(selection, filter.id) ? selection[filter.id] : undefined
    const value = explicit !== undefined ? explicit : filter.defaultValue
    if (!isBlank(value)) out[filter.id] = value
  }
  return out
}

export type AppliedDashboardFilters = {
  filters: FilterExpr[]
  /** Filter ids that narrowed this tile. */
  applied: string[]
  /** Filter ids with a selection that this tile does not map (UI shows an "ignored" icon). */
  ignored: string[]
}

/** Conditions the dashboard filters add to one tile (`allowedFields` limits mappings to fields of the tile's dataset). */
export function tileFilterConditions(
  config: DashboardFiltersInput,
  tileId: string,
  selection: Record<string, unknown> | undefined,
  options: { now?: Date; allowedFields?: ReadonlySet<string> } = {},
): AppliedDashboardFilters {
  const values = effectiveFilterValues(config.filters, selection)
  const mapping = config.mappings[tileId] ?? {}
  const out: AppliedDashboardFilters = { filters: [], applied: [], ignored: [] }
  for (const filter of config.filters) {
    if (!(filter.id in values)) continue
    const field = mapping[filter.id]
    if (!field || (options.allowedFields && !options.allowedFields.has(field))) {
      out.ignored.push(filter.id)
      continue
    }
    const expr = filterSelectionExpr(filter, field, values[filter.id], options.now)
    if (!expr) continue
    out.filters.push(expr)
    out.applied.push(filter.id)
  }
  return out
}

/** Append extra AND conditions to a definition (`having` is untouched). */
export function appendDefinitionFilters<T extends ReportDefinition>(definition: T, extra: readonly FilterExpr[]): T {
  if (!extra.length) return definition
  return { ...definition, filters: [...(definition.filters ?? []), ...extra] }
}
