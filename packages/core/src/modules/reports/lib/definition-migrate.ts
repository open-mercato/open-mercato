import {
  effectiveChartGroupBy,
  measureAlias,
  type ChartKind,
  type ChartSpec,
  type ColumnFormats,
  type DateGranularity,
  type DateRangeToken,
  type FilterOp,
  type MeasureExpr,
  type ReportType,
  type Sort,
} from '@open-mercato/shared/modules/reports/dsl'
import { limitChartYFields, resolveChartXField, supportsSeriesField, syncChartYFields } from './chart-spec'

/**
 * Builder-side report definition shapes. They mirror `ReportDefinition` from
 * the shared DSL with two editor affordances: a pivot `value` may be `null`
 * while the user is still picking it, and a chart always carries explicit
 * `groupBy` / `measures` arrays.
 */
export type BuilderLiteralFilter = { kind: 'literal'; field: string; op: FilterOp; value?: unknown }
export type BuilderParameterFilter = { kind: 'parameter'; field: string; op: FilterOp; parameter: string }
export type BuilderDateRangeFilter = { kind: 'date_range'; field: string; token: DateRangeToken; from?: string; to?: string }
export type BuilderFilter = BuilderLiteralFilter | BuilderParameterFilter | BuilderDateRangeFilter

export type BuilderChartSpec = Pick<ChartSpec, 'type' | 'xField' | 'yFields' | 'seriesField' | 'stacked' | 'showLegend' | 'xAxisLabel' | 'yAxisLabel'>

type BuilderCommon = {
  filters: BuilderFilter[]
  columnFormats?: ColumnFormats
  /** Date bucket per group key (grouped / pivot / chart). */
  granularity?: Record<string, DateGranularity>
}

export type FlatListDefinition = BuilderCommon & { type: 'flat_list'; fields: string[]; sort: Sort[]; limit?: number }
export type GroupedDefinition = BuilderCommon & {
  type: 'grouped'
  fields: string[]
  groupBy: string[]
  measures: MeasureExpr[]
  sort: Sort[]
  limit?: number
}
export type PivotDefinition = BuilderCommon & { type: 'pivot'; rows: string[]; cols: string[]; value: MeasureExpr | null }
export type ChartDefinition = BuilderCommon & {
  type: 'chart'
  chart: BuilderChartSpec
  groupBy: string[]
  measures: MeasureExpr[]
  limit?: number
}
export type SummaryDefinition = BuilderCommon & { type: 'summary'; measures: MeasureExpr[] }

export type BuilderDefinition =
  | FlatListDefinition
  | GroupedDefinition
  | PivotDefinition
  | ChartDefinition
  | SummaryDefinition

export const REPORT_TYPES: readonly ReportType[] = ['flat_list', 'grouped', 'pivot', 'chart', 'summary']

/** Chart kinds that plot exactly one Y series (the server validator enforces it). */
export const SINGLE_SERIES_CHART_KINDS: ReadonlySet<ChartKind> = new Set<ChartKind>(['pie', 'donut', 'scatter', 'funnel'])
/**
 * Chart types whose X axis may be a measure. A scatter over grouped rows needs a
 * numeric X: a group key is a category or a date, so X is a measure and each
 * group is one point.
 */
export const MEASURE_X_CHART_KINDS: ReadonlySet<ChartKind> = new Set<ChartKind>(['scatter'])

export function defaultDefinition(type: ReportType): BuilderDefinition {
  switch (type) {
    case 'flat_list':
      return { type, fields: [], filters: [], sort: [] }
    case 'grouped':
      return { type, fields: [], groupBy: [], measures: [], filters: [], sort: [] }
    case 'pivot':
      return { type, rows: [], cols: [], value: null, filters: [] }
    case 'chart':
      return { type, chart: { type: 'bar', xField: '', yFields: [] }, filters: [], groupBy: [], measures: [] }
    case 'summary':
      return { type, measures: [], filters: [] }
  }
}

/** What a type switch could not carry into the target type. */
export type DroppedSlot = 'fields' | 'groupBy' | 'cols' | 'measures' | 'sort' | 'limit' | 'chart'

export type DroppedItem =
  | { slot: 'fields' | 'groupBy' | 'cols' | 'sort'; field: string }
  | { slot: 'measures'; field: string; aggregation: MeasureExpr['aggregation']; alias: string }
  | { slot: 'limit'; value: number }
  | { slot: 'chart'; chartType: ChartKind }

export type MigrationResult = { definition: BuilderDefinition; dropped: DroppedItem[] }

type Slots = {
  fields: string[]
  dims: string[]
  cols: string[]
  measures: MeasureExpr[]
  sort: Sort[]
  limit?: number
  chart?: BuilderChartSpec
}

function uniq(values: readonly string[]): string[] {
  const out: string[] = []
  for (const value of values) if (value && !out.includes(value)) out.push(value)
  return out
}

function extractSlots(def: BuilderDefinition): Slots {
  switch (def.type) {
    case 'flat_list':
      return { fields: [...def.fields], dims: [], cols: [], measures: [], sort: [...def.sort], limit: def.limit }
    case 'grouped':
      return {
        fields: [...def.fields],
        dims: [...def.groupBy],
        cols: [],
        measures: [...def.measures],
        sort: [...def.sort],
        limit: def.limit,
      }
    case 'pivot':
      return { fields: [], dims: [...def.rows], cols: [...def.cols], measures: def.value && def.value.field ? [def.value] : [], sort: [] }
    case 'chart':
      return {
        fields: [],
        dims: effectiveChartGroupBy(def),
        cols: [],
        measures: [...def.measures],
        sort: [],
        limit: def.limit,
        chart: def.chart,
      }
    case 'summary':
      return { fields: [], dims: [], cols: [], measures: [...def.measures], sort: [] }
  }
}

function dropFields(slot: 'fields' | 'groupBy' | 'cols', fields: readonly string[]): DroppedItem[] {
  return fields.map((field) => ({ slot, field }))
}

function dropMeasures(measures: readonly MeasureExpr[]): DroppedItem[] {
  return measures.map((m) => ({ slot: 'measures', field: m.field, aggregation: m.aggregation, alias: measureAlias(m) }))
}

function keepSort(sort: readonly Sort[], available: ReadonlySet<string>): { kept: Sort[]; dropped: DroppedItem[] } {
  const kept: Sort[] = []
  const dropped: DroppedItem[] = []
  for (const entry of sort) {
    if (available.has(entry.field)) kept.push({ ...entry })
    else dropped.push({ slot: 'sort', field: entry.field })
  }
  return { kept, dropped }
}

function chartYFieldsFor(chartType: ChartKind, measures: readonly MeasureExpr[]): string[] {
  const aliases = measures.map((m) => measureAlias(m))
  return SINGLE_SERIES_CHART_KINDS.has(chartType) ? aliases.slice(0, 1) : aliases
}

/**
 * Map a definition onto another report type, keeping every slot the target
 * can represent:
 *
 * - `fields` ↔ `fields` (flat list / grouped); a flat list also absorbs the
 *   group keys and pivot axes as plain columns.
 * - `groupBy` ↔ pivot `rows` ↔ chart `groupBy` (an implicit chart X field
 *   counts as its group key).
 * - `measures` ↔ pivot `value` (first measure) ↔ chart `measures`/`yFields`.
 * - `filters` and `columnFormats` always carry over.
 * - `sort` survives only when its field still exists in the target.
 *
 * Anything the target cannot represent is listed in `dropped`.
 */
export function migrateDefinition(prev: BuilderDefinition, nextType: ReportType): MigrationResult {
  if (prev.type === nextType) return { definition: prev, dropped: [] }
  const result = migrateSlots(prev, nextType)
  const granularity = carryGranularity(prev.granularity, result.definition)
  const { granularity: _ignored, ...rest } = result.definition
  return {
    definition: (granularity ? { ...rest, granularity } : rest) as BuilderDefinition,
    dropped: result.dropped,
  }
}

/** The keys a definition's `granularity` map may name (its group keys). */
export function groupKeysOf(def: BuilderDefinition): string[] {
  switch (def.type) {
    case 'grouped':
      return def.groupBy
    case 'chart':
      return effectiveChartGroupBy(def)
    case 'pivot':
      return [...def.rows, ...def.cols]
    default:
      return []
  }
}

function carryGranularity(
  granularity: Record<string, DateGranularity> | undefined,
  next: BuilderDefinition,
): Record<string, DateGranularity> | undefined {
  if (!granularity) return undefined
  const keys = new Set(groupKeysOf(next))
  const out: Record<string, DateGranularity> = {}
  for (const [key, unit] of Object.entries(granularity)) if (keys.has(key)) out[key] = unit
  return Object.keys(out).length ? out : undefined
}

/**
 * Drops `granularity` entries whose key is no longer a group key (a removed
 * chip, a changed chart X field). The validator rejects such keys, so the
 * builder prunes them on every edit. Returns `def` itself when nothing changes.
 */
export function pruneGranularity<T extends BuilderDefinition>(def: T): T {
  if (!def.granularity) return def
  const kept = carryGranularity(def.granularity, def)
  if (kept && Object.keys(kept).length === Object.keys(def.granularity).length) return def
  const { granularity: _dropped, ...rest } = def
  return (kept ? { ...rest, granularity: kept } : rest) as T
}

/** Sets (or, with `null`, clears) the date bucket of one group key. */
export function setGroupKeyGranularity<T extends BuilderDefinition>(def: T, key: string, unit: DateGranularity | null): T {
  const next: Record<string, DateGranularity> = { ...(def.granularity ?? {}) }
  if (unit) next[key] = unit
  else delete next[key]
  const { granularity: _previous, ...rest } = def
  return (Object.keys(next).length ? { ...rest, granularity: next } : rest) as T
}

/**
 * Stored-definition upgrade: `groupBy` / pivot `rows` / `cols` entries may be
 * `{ field, granularity }` objects in addition to plain field keys. They are
 * normalised to the canonical shape — string keys plus a `granularity` map —
 * so every consumer keeps reading `string[]`. Unknown input passes through
 * for the validator to reject.
 */
export function normalizeGroupByEntries(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const def = raw as Record<string, unknown>
  const granularity: Record<string, unknown> =
    def.granularity && typeof def.granularity === 'object' && !Array.isArray(def.granularity)
      ? { ...(def.granularity as Record<string, unknown>) }
      : {}
  let changed = false
  const normalizeList = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value
    return value.map((entry) => {
      if (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as { field?: unknown }).field === 'string') {
        changed = true
        const { field, granularity: unit } = entry as { field: string; granularity?: unknown }
        if (unit !== undefined && unit !== null) granularity[field] = unit
        return field
      }
      return entry
    })
  }
  const next: Record<string, unknown> = { ...def }
  for (const key of ['groupBy', 'rows', 'cols']) {
    if (key in def) next[key] = normalizeList(def[key])
  }
  if (!changed) return raw
  if (Object.keys(granularity).length) next.granularity = granularity
  return next
}

/**
 * Stored-definition upgrade: grouped reports saved `hideDetails` for "show
 * only subtotal and total rows". The key is `subtotalsOnly` now (Details is
 * the grouped report's record columns); the old key is mapped on read and
 * dropped. An explicit `subtotalsOnly` wins. Unknown input passes through.
 */
export function migrateLegacyDefinitionKeys(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const def = raw as Record<string, unknown>
  if (!('hideDetails' in def)) return raw
  const { hideDetails, ...rest } = def
  if (rest.subtotalsOnly === undefined && typeof hideDetails === 'boolean') rest.subtotalsOnly = hideDetails
  return rest
}

/** Stored-definition read shim: group-key entries and legacy keys, in one pass. */
export function normalizeStoredDefinition(raw: unknown): unknown {
  return migrateLegacyDefinitionKeys(normalizeGroupByEntries(raw))
}

/** `subtotalsOnly` of a grouped definition, reading the legacy `hideDetails` key too. */
export function subtotalsOnlyOf(definition: object): boolean {
  const migrated = migrateLegacyDefinitionKeys(definition) as { subtotalsOnly?: unknown }
  return migrated.subtotalsOnly === true
}

function migrateSlots(prev: BuilderDefinition, nextType: ReportType): MigrationResult {
  const slots = extractSlots(prev)
  const common: BuilderCommon = {
    filters: prev.filters.map((filter) => ({ ...filter })),
    ...(prev.columnFormats ? { columnFormats: { ...prev.columnFormats } } : {}),
  }
  const dropped: DroppedItem[] = []
  if (slots.chart && nextType !== 'chart' && slots.chart.xField) {
    dropped.push({ slot: 'chart', chartType: slots.chart.type })
  }

  switch (nextType) {
    case 'flat_list': {
      const fields = uniq([...slots.fields, ...slots.dims, ...slots.cols])
      dropped.push(...dropMeasures(slots.measures))
      const sort = keepSort(slots.sort, new Set(fields))
      dropped.push(...sort.dropped)
      return {
        definition: {
          type: 'flat_list',
          fields,
          sort: sort.kept,
          ...common,
          ...(slots.limit ? { limit: slots.limit } : {}),
        },
        dropped,
      }
    }
    case 'grouped': {
      const groupBy = uniq([...slots.dims, ...slots.cols])
      const fields = uniq(slots.fields)
      const measures = slots.measures.map((m) => ({ ...m }))
      const available = new Set([...fields, ...groupBy, ...measures.map((m) => measureAlias(m))])
      const sort = keepSort(slots.sort, available)
      dropped.push(...sort.dropped)
      return {
        definition: {
          type: 'grouped',
          fields,
          groupBy,
          measures,
          sort: sort.kept,
          ...common,
          ...(slots.limit ? { limit: slots.limit } : {}),
        },
        dropped,
      }
    }
    case 'pivot': {
      const cols = uniq(slots.cols)
      const rows = uniq(slots.dims).filter((key) => !cols.includes(key))
      dropped.push(...dropFields('fields', slots.fields.filter((key) => !rows.includes(key) && !cols.includes(key))))
      const [value, ...rest] = slots.measures
      dropped.push(...dropMeasures(rest))
      dropped.push(...slots.sort.map((entry): DroppedItem => ({ slot: 'sort', field: entry.field })))
      if (slots.limit) dropped.push({ slot: 'limit', value: slots.limit })
      return {
        definition: { type: 'pivot', rows, cols, value: value ? { ...value } : null, ...common },
        dropped,
      }
    }
    case 'chart': {
      const groupBy = uniq([...slots.dims, ...slots.cols])
      const measures = slots.measures.map((m) => ({ ...m }))
      dropped.push(...dropFields('fields', slots.fields.filter((key) => !groupBy.includes(key))))
      dropped.push(...slots.sort.map((entry): DroppedItem => ({ slot: 'sort', field: entry.field })))
      const chartType: ChartKind = 'bar'
      return {
        definition: {
          type: 'chart',
          chart: { type: chartType, xField: groupBy[0] ?? '', yFields: chartYFieldsFor(chartType, measures) },
          groupBy,
          measures,
          ...common,
          ...(slots.limit ? { limit: slots.limit } : {}),
        },
        dropped,
      }
    }
    case 'summary': {
      dropped.push(...dropFields('fields', slots.fields))
      dropped.push(...dropFields('groupBy', slots.dims))
      dropped.push(...dropFields('cols', slots.cols))
      dropped.push(...slots.sort.map((entry): DroppedItem => ({ slot: 'sort', field: entry.field })))
      if (slots.limit) dropped.push({ slot: 'limit', value: slots.limit })
      return {
        definition: { type: 'summary', measures: slots.measures.map((m) => ({ ...m })), ...common },
        dropped,
      }
    }
  }
}

/**
 * Per-type session draft stash. When the user leaves type A, its exact
 * definition is stored together with the edit revision at that moment. Coming
 * back to A with no edits made in between restores A exactly; any edit in the
 * meantime invalidates the stash and the slots are migrated from the current
 * definition instead.
 */
export type DraftStash = Partial<Record<ReportType, { definition: BuilderDefinition; revision: number }>>

export type TypeSwitchResult = MigrationResult & { stash: DraftStash; restored: boolean }

export function switchDefinitionType(
  current: BuilderDefinition,
  nextType: ReportType,
  stash: DraftStash,
  revision: number,
): TypeSwitchResult {
  if (current.type === nextType) return { definition: current, dropped: [], stash, restored: false }
  const nextStash: DraftStash = { ...stash, [current.type]: { definition: current, revision } }
  const saved = stash[nextType]
  if (saved && saved.revision === revision) {
    return { definition: saved.definition, dropped: [], stash: nextStash, restored: true }
  }
  return { ...migrateDefinition(current, nextType), stash: nextStash, restored: false }
}

/**
 * Keep a chart definition valid after an edit (F13): measure additions and
 * removals flow into `chart.yFields` (single-series kinds keep one), and an
 * X field that is no longer a group key falls back to the first one.
 * Non-chart definitions pass through unchanged.
 */
function summaryFormulaAliases(definition: BuilderDefinition): string[] {
  const formulas = (definition as { summaryFormulas?: unknown }).summaryFormulas
  if (!Array.isArray(formulas)) return []
  return formulas
    .map((formula) => (formula && typeof formula === 'object' ? (formula as { alias?: unknown }).alias : undefined))
    .filter((alias): alias is string => typeof alias === 'string' && alias.length > 0)
}

/** Chart Y series may be measure aliases or summary-formula aliases. */
export function reconcileChartDefinition(prev: BuilderDefinition, next: BuilderDefinition): BuilderDefinition {
  if (next.type !== 'chart') return next
  const prevMeasures = prev.type === 'chart' ? prev.measures : next.measures
  const aliases = next.measures.map((m) => measureAlias(m))
  const summaryAliases = summaryFormulaAliases(next)
  const xField = resolveChartXField(next.chart.xField, next.groupBy, MEASURE_X_CHART_KINDS.has(next.chart.type) ? aliases : [])
  const seriesField = keptSeriesField(next.chart.type, next.chart.seriesField, xField, next.groupBy)
  const limits = { xField, seriesField }
  const synced = prevMeasures === next.measures
    ? limitChartYFields(next.chart.type, next.chart.yFields, [...aliases, ...summaryAliases], limits)
    : [
        ...syncChartYFields({ ...next.chart, ...limits }, prevMeasures, next.measures),
        ...next.chart.yFields.filter((y) => summaryAliases.includes(y)),
      ]
  const yFields = SINGLE_SERIES_CHART_KINDS.has(next.chart.type) || seriesField ? synced.slice(0, 1) : synced
  const unchanged = xField === next.chart.xField
    && seriesField === next.chart.seriesField
    && yFields.length === next.chart.yFields.length
    && yFields.every((y, idx) => y === next.chart.yFields[idx])
  if (unchanged) return next
  const chart: BuilderChartSpec = { ...next.chart, xField, yFields }
  if (seriesField) chart.seriesField = seriesField
  else delete chart.seriesField
  return { ...next, chart }
}

/** A "Stack by" field survives only on bar / line / area, as a group key other than X. */
function keptSeriesField(type: ChartKind, seriesField: string | undefined, xField: string, groupBy: readonly string[]): string | undefined {
  if (!seriesField || !supportsSeriesField(type)) return undefined
  if (seriesField === xField || !groupBy.includes(seriesField)) return undefined
  return seriesField
}
