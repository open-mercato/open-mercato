import type { MeasureExpr, Row } from './aggregator'
import { measureAlias, readFieldValue } from './aggregator'

export type ChartType = 'bar' | 'line' | 'pie' | 'donut' | 'area' | 'scatter' | 'combo' | 'funnel'

export type ChartSpec = {
  type: ChartType
  xField: string
  yFields: string[]
  /** "Stack by": a group key whose values split the single Y measure into series (bar / line / area). */
  seriesField?: string
  stacked?: boolean
  showLegend?: boolean
  /** Optional named DS chart colors (`blue`, `emerald`, …) overriding the default palette. */
  palette?: string[]
  /** Optional axis titles set by the report author (cartesian charts). */
  xAxisLabel?: string
  yAxisLabel?: string
}

/**
 * Default series palette: named DS chart tokens resolved by `resolveChartColor`
 * from `@open-mercato/ui/backend/charts/ChartUtils`. Ordered for contrast between
 * neighbouring series rather than following the theme's `--chart-1..5` ramp.
 */
export const REPORT_CHART_PALETTE: readonly string[] = [
  'blue',
  'emerald',
  'violet',
  'amber',
  'rose',
  'cyan',
  'indigo',
  'pink',
  'teal',
  'orange',
]

/** Palette for a spec: the persisted `palette` when set, the default otherwise. */
export function chartPaletteFor(spec: Pick<ChartSpec, 'palette'>): readonly string[] {
  const custom = (spec.palette ?? []).filter((name) => typeof name === 'string' && name.length > 0)
  return custom.length > 0 ? custom : REPORT_CHART_PALETTE
}

/** Color name for the `index`-th series (wraps around the palette). */
export function chartColorName(palette: readonly string[], index: number): string {
  const source = palette.length > 0 ? palette : REPORT_CHART_PALETTE
  return source[((index % source.length) + source.length) % source.length]
}

export type DataLabelsMode = 'auto' | boolean

/** Above this many points, automatic data labels would overlap. */
export const AUTO_DATA_LABEL_MAX_POINTS = 12

/**
 * Whether value labels are drawn on the marks. `auto` labels a single,
 * unstacked bar series with few enough points to stay legible.
 */
export function shouldShowDataLabels(
  mode: DataLabelsMode | undefined,
  input: { kind: ChartRenderPlan['kind']; pointCount: number; seriesCount: number; stacked?: boolean },
): boolean {
  if (mode === true) return input.pointCount > 0
  if (mode === false) return false
  return (
    input.kind === 'bar' &&
    input.seriesCount === 1 &&
    !input.stacked &&
    input.pointCount > 0 &&
    input.pointCount <= AUTO_DATA_LABEL_MAX_POINTS
  )
}

/** True when the plan has nothing numeric to plot. */
export function isChartPlanEmpty(plan: ChartRenderPlan): boolean {
  if (plan.kind === 'pie' || plan.kind === 'donut' || plan.kind === 'funnel') return plan.data.length === 0
  if (plan.kind === 'scatter') return plan.series.every((s) => s.data.length === 0)
  let keys: string[] = []
  if (plan.kind === 'combo') keys = plan.series.map((s) => s.key)
  else if (plan.kind === 'bar' || plan.kind === 'line' || plan.kind === 'area') keys = plan.categories
  if (plan.data.length === 0 || keys.length === 0) return true
  return !plan.data.some((row) => keys.some((key) => coerceNumber(row[key]) !== undefined))
}

/** Shorten a long category label for an axis tick; the tooltip keeps the full value. */
export function truncateAxisLabel(label: unknown, max = 18): string {
  const text = label === null || label === undefined ? '' : String(label)
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(1, max - 1))}…`
}

/**
 * Project aggregated rows + a ChartSpec into the wide-format `{ index, data, categories }`
 * shape consumed by `BarChart` / `LineChart` / `AreaChart`.
 *
 * - `index` is `spec.xField`.
 * - `categories` are `spec.yFields`. When `yFields` is empty we fall back to every numeric
 *   key on the first row that is not the xField — so a freshly-saved chart still renders
 *   something on first preview.
 * - Rows are returned as-is, projected to `{ [index]: ..., [yField]: ... }` so the chart
 *   wrappers (which read `dataKey={category}`) can plot them.
 */
export function buildWideChartData(spec: ChartSpec, rows: readonly Row[]): {
  index: string
  categories: string[]
  data: Row[]
} {
  const categories = spec.yFields.length > 0
    ? [...spec.yFields]
    : inferNumericKeys(rows, spec.xField)
  const data: Row[] = rows.map((row) => {
    const projection: Row = { [spec.xField]: readFieldValue(row, spec.xField) }
    for (const key of categories) projection[key] = readFieldValue(row, key)
    return projection
  })
  return { index: spec.xField, categories, data }
}

/**
 * Project rows into `[{ name, value }]` for `PieChart` / `DonutChart`. Pie/donut charts
 * accept exactly one yField — the spec validator enforces that. We pick the first yField
 * (or the first inferred numeric key) and label each slice by the xField value.
 */
export function buildPieChartData(spec: ChartSpec, rows: readonly Row[]): Array<{ name: string; value: number }> {
  const valueKey = spec.yFields[0] ?? inferNumericKeys(rows, spec.xField)[0]
  if (!valueKey) return []
  const out: Array<{ name: string; value: number }> = []
  for (const row of rows) {
    const rawName = readFieldValue(row, spec.xField)
    const rawValue = readFieldValue(row, valueKey)
    const num = coerceNumber(rawValue)
    if (num === undefined) continue
    out.push({ name: String(rawName ?? ''), value: num })
  }
  return out
}

/**
 * Project rows into the `series` shape consumed by `ScatterChart`. A scatter chart has
 * exactly one yField. Each row becomes a point with `{ [xField]: x, [yField]: y }`.
 *
 * If `groupKey` is supplied, points are split into one series per distinct group value
 * (so the chart legend shows multiple colored clouds). Otherwise the whole set is a
 * single series labeled with the yField alias.
 */
export function buildScatterChartData(
  spec: ChartSpec,
  rows: readonly Row[],
  options?: { groupKey?: string },
): Array<{ name: string; data: Row[] }> {
  const yKey = spec.yFields[0]
  if (!yKey) return []
  const groupKey = options?.groupKey
  if (!groupKey) {
    const points: Row[] = []
    for (const row of rows) {
      const x = coerceNumber(readFieldValue(row, spec.xField))
      const y = coerceNumber(readFieldValue(row, yKey))
      if (x === undefined || y === undefined) continue
      points.push({ [spec.xField]: x, [yKey]: y })
    }
    return [{ name: yKey, data: points }]
  }
  const groups = new Map<string, Row[]>()
  const groupOrder: string[] = []
  for (const row of rows) {
    const x = coerceNumber(readFieldValue(row, spec.xField))
    const y = coerceNumber(readFieldValue(row, yKey))
    if (x === undefined || y === undefined) continue
    const rawGroup = readFieldValue(row, groupKey)
    const groupLabel = rawGroup === null || rawGroup === undefined ? '∅' : String(rawGroup)
    if (!groups.has(groupLabel)) {
      groups.set(groupLabel, [])
      groupOrder.push(groupLabel)
    }
    groups.get(groupLabel)!.push({ [spec.xField]: x, [yKey]: y })
  }
  return groupOrder.map((label) => ({ name: label, data: groups.get(label) ?? [] }))
}

/**
 * Build the `series` array for `ComboChart`. Each yField becomes a series; the first
 * yField is rendered as bar by default, subsequent as line. Callers can override with
 * a `kindFor` function for finer control.
 */
export function buildComboSeries(
  spec: ChartSpec,
  options?: { kindFor?: (alias: string, index: number) => 'bar' | 'line' | 'area' },
): Array<{ key: string; label: string; kind: 'bar' | 'line' | 'area'; stackId?: string }> {
  const kindFor = options?.kindFor ?? ((_alias, index) => (index === 0 ? 'bar' : 'line'))
  return spec.yFields.map((alias, idx) => ({
    key: alias,
    label: alias,
    kind: kindFor(alias, idx),
    stackId: spec.stacked && kindFor(alias, idx) === 'bar' ? 'combo-stack-1' : undefined,
  }))
}

/** One funnel step. Percentages are ratios (1 = 100%); null when the base step is missing or zero. */
export type FunnelStep = { name: string; value: number; pctOfFirst: number | null; pctOfPrevious: number | null }

/** Add "% of first step" and "% of previous step" to funnel steps (the first step has no previous). */
export function funnelPercentages(entries: ReadonlyArray<{ name: string; value: number }>): FunnelStep[] {
  const first = entries[0]?.value
  return entries.map((entry, index) => {
    const previous = index > 0 ? entries[index - 1].value : undefined
    return {
      name: entry.name,
      value: entry.value,
      pctOfFirst: typeof first === 'number' && first !== 0 ? entry.value / first : null,
      pctOfPrevious: typeof previous === 'number' && previous !== 0 ? entry.value / previous : null,
    }
  })
}

/**
 * Funnel steps in result row order: the X value names a step, the single Y
 * measure is its value. Rows without a numeric value are skipped.
 */
export function buildFunnelData(
  spec: ChartSpec,
  rows: readonly Row[],
  nameOf?: (value: unknown, row: Row) => string,
): FunnelStep[] {
  const valueKey = spec.yFields[0] ?? inferNumericKeys(rows, spec.xField)[0]
  if (!valueKey) return []
  const entries: Array<{ name: string; value: number }> = []
  for (const row of rows) {
    const value = coerceNumber(readFieldValue(row, valueKey))
    if (value === undefined) continue
    const rawName = readFieldValue(row, spec.xField)
    entries.push({ name: nameOf ? nameOf(rawName, row) : String(rawName ?? ''), value })
  }
  return funnelPercentages(entries)
}

/** Most series a "Stack by" chart draws; the smallest of the rest are summed into "Other". */
export const CHART_SERIES_MAX = 12
/** Series key of the summed "Other" series. */
export const OTHER_SERIES_KEY = '__series_other'
const NULL_SERIES_KEY = '\u0000'

/** Chart types that accept a "Stack by" `seriesField`. */
export const SERIES_FIELD_CHART_TYPES: ReadonlySet<ChartType> = new Set<ChartType>(['bar', 'line', 'area'])

export function supportsSeriesField(type: ChartType): boolean {
  return SERIES_FIELD_CHART_TYPES.has(type)
}

/** The active "Stack by" field of a spec, or undefined when the chart type ignores it. */
export function activeSeriesField(spec: Pick<ChartSpec, 'type' | 'xField' | 'seriesField'>): string | undefined {
  const field = spec.seriesField
  if (!field || field === spec.xField || !supportsSeriesField(spec.type)) return undefined
  return field
}

/** One series of a pivoted ("Stack by") plan: `value` is the stored series value. */
export type ChartSeriesEntry = { key: string; value: unknown; other?: boolean }
export type ChartSeriesPivot = { field: string; valueField: string; series: ChartSeriesEntry[] }

function seriesValueKey(value: unknown): string {
  return value === null || value === undefined ? NULL_SERIES_KEY : String(value)
}

/**
 * Long → wide pivot of a "Stack by" chart: one output row per X value (in
 * result order), one numeric column per `seriesField` value. Series follow the
 * defined order of the field when given, else their total (descending). Past
 * `max` series, the largest `max - 1` stay and the rest are summed into
 * "Other". A missing X / series combination is null.
 */
export function buildSeriesPivotData(
  spec: ChartSpec,
  rows: readonly Row[],
  options: { definedOrder?: readonly string[]; max?: number } = {},
): { index: string; categories: string[]; data: Row[]; pivot: ChartSeriesPivot } {
  const field = activeSeriesField(spec) ?? spec.seriesField ?? ''
  const valueField = spec.yFields[0] ?? inferNumericKeys(rows, spec.xField).find((key) => key !== field) ?? ''
  const xValues = new Map<string, unknown>()
  const seriesInfo = new Map<string, { value: unknown; total: number; first: number }>()
  const cells = new Map<string, Map<string, number>>()
  for (const row of rows) {
    const x = readFieldValue(row, spec.xField)
    const xKey = seriesValueKey(x)
    if (!xValues.has(xKey)) xValues.set(xKey, x)
    const seriesValue = readFieldValue(row, field)
    const seriesKey = seriesValueKey(seriesValue)
    let info = seriesInfo.get(seriesKey)
    if (!info) {
      info = { value: seriesValue, total: 0, first: seriesInfo.size }
      seriesInfo.set(seriesKey, info)
    }
    const amount = coerceNumber(readFieldValue(row, valueField))
    if (amount === undefined) continue
    info.total += amount
    const line = cells.get(xKey) ?? new Map<string, number>()
    cells.set(xKey, line)
    line.set(seriesKey, (line.get(seriesKey) ?? 0) + amount)
  }
  const byTotal = [...seriesInfo.entries()]
    .sort(([, a], [, b]) => b.total - a.total || a.first - b.first)
    .map(([key]) => key)
  const totalRank = new Map(byTotal.map((key, idx) => [key, idx]))
  const max = Math.max(2, options.max ?? CHART_SERIES_MAX)
  const overflow = byTotal.length > max
  const kept = overflow ? byTotal.slice(0, max - 1) : byTotal
  const definedRank = options.definedOrder && options.definedOrder.length > 0
    ? new Map(options.definedOrder.map((value, idx) => [value, idx]))
    : null
  const ordered = definedRank
    ? [...kept].sort((a, b) => {
        const ra = definedRank.get(a) ?? Number.MAX_SAFE_INTEGER
        const rb = definedRank.get(b) ?? Number.MAX_SAFE_INTEGER
        return ra - rb || (totalRank.get(a) ?? 0) - (totalRank.get(b) ?? 0)
      })
    : kept
  const keyBySeries = new Map(ordered.map((seriesKey, idx) => [seriesKey, `__series_${idx}`]))
  const series: ChartSeriesEntry[] = ordered.map((seriesKey) => ({
    key: keyBySeries.get(seriesKey) as string,
    value: seriesInfo.get(seriesKey)?.value ?? null,
  }))
  if (overflow) series.push({ key: OTHER_SERIES_KEY, value: null, other: true })
  const data: Row[] = [...xValues.entries()].map(([xKey, x]) => {
    const out: Row = { [spec.xField]: x }
    for (const entry of series) out[entry.key] = null
    for (const [seriesKey, amount] of cells.get(xKey) ?? []) {
      const target = keyBySeries.get(seriesKey) ?? OTHER_SERIES_KEY
      const current = out[target]
      out[target] = (typeof current === 'number' ? current : 0) + amount
    }
    return out
  })
  return { index: spec.xField, categories: series.map((entry) => entry.key), data, pivot: { field, valueField, series } }
}

/**
 * Convenience: render-ready props for whichever chart wrapper matches `spec.type`.
 * Use this when you want one switch site instead of branching on chart.type yourself.
 * A bar / line / area plan with `pivot` is a "Stack by" chart: categories are
 * synthetic series keys, `pivot.series` maps them back to series values.
 */
export type ChartRenderPlan =
  | { kind: 'bar' | 'line' | 'area'; index: string; categories: string[]; data: Row[]; stacked?: boolean; showLegend?: boolean; pivot?: ChartSeriesPivot }
  | { kind: 'pie' | 'donut'; data: Array<{ name: string; value: number }>; showLegend?: boolean }
  | { kind: 'funnel'; data: FunnelStep[]; showLegend?: boolean }
  | { kind: 'scatter'; xField: string; yField: string; series: Array<{ name: string; data: Row[] }>; showLegend?: boolean; groupKey?: string }
  | { kind: 'combo'; index: string; data: Row[]; series: Array<{ key: string; label: string; kind: 'bar' | 'line' | 'area'; stackId?: string }>; showLegend?: boolean }

export type ChartRenderPlanOptions = {
  /** The report's group keys. A scatter whose X is a measure plots one point per group, one series per group value. */
  groupBy?: readonly string[]
  /** Defined order of the "Stack by" field's values (`meta.columns[].definedOrder`); without it series sort by total. */
  seriesOrder?: readonly string[]
}

export function buildChartRenderPlan(spec: ChartSpec, rows: readonly Row[], options?: ChartRenderPlanOptions): ChartRenderPlan {
  if (spec.type === 'funnel') {
    return { kind: 'funnel', data: buildFunnelData(spec, rows), showLegend: spec.showLegend }
  }
  if (spec.type === 'pie' || spec.type === 'donut') {
    return {
      kind: spec.type,
      data: buildPieChartData(spec, rows),
      showLegend: spec.showLegend,
    }
  }
  if (spec.type === 'scatter') {
    const groupKey = options?.groupBy?.find((key) => key !== spec.xField)
    return {
      kind: 'scatter',
      xField: spec.xField,
      yField: spec.yFields[0] ?? '',
      series: buildScatterChartData(spec, rows, { groupKey }),
      showLegend: spec.showLegend,
      ...(groupKey ? { groupKey } : {}),
    }
  }
  if (spec.type === 'combo') {
    const wide = buildWideChartData(spec, rows)
    return {
      kind: 'combo',
      index: wide.index,
      data: wide.data,
      series: buildComboSeries(spec),
      showLegend: spec.showLegend,
    }
  }
  if (activeSeriesField(spec)) {
    const pivoted = buildSeriesPivotData(spec, rows, { definedOrder: options?.seriesOrder })
    return {
      kind: spec.type,
      index: pivoted.index,
      categories: pivoted.categories,
      data: pivoted.data,
      stacked: spec.stacked,
      showLegend: spec.showLegend,
      pivot: pivoted.pivot,
    }
  }
  const wide = buildWideChartData(spec, rows)
  return {
    kind: spec.type,
    index: wide.index,
    categories: wide.categories,
    data: wide.data,
    stacked: spec.stacked,
    showLegend: spec.showLegend,
  }
}

function coerceNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return undefined
    const num = Number(trimmed)
    return Number.isFinite(num) ? num : undefined
  }
  if (typeof value === 'bigint') {
    const num = Number(value)
    return Number.isFinite(num) ? num : undefined
  }
  return undefined
}

function inferNumericKeys(rows: readonly Row[], excludeKey: string): string[] {
  const first = rows[0]
  if (!first) return []
  const out: string[] = []
  for (const key of Object.keys(first)) {
    if (key === excludeKey) continue
    if (coerceNumber(first[key]) !== undefined) out.push(key)
  }
  return out
}

/**
 * Helper used by callers that hold `MeasureExpr` arrays (e.g. the builder save path):
 * derive the wire-format alias the aggregator will write under for each measure, so
 * the chart's `yFields` align with whatever the executor produced.
 */
export function aliasesFor(measures: readonly MeasureExpr[]): string[] {
  return measures.map((m) => measureAlias(m))
}

/** Chart kinds that plot exactly one Y series. */
export function isSingleSeriesChart(type: ChartType): boolean {
  return type === 'pie' || type === 'donut' || type === 'scatter' || type === 'funnel'
}

/** Whether a spec plots exactly one Y measure: single-series kinds, and any chart with a "Stack by" field. */
export function plotsOneMeasure(spec: Pick<ChartSpec, 'type' | 'xField' | 'seriesField'>): boolean {
  return isSingleSeriesChart(spec.type) || activeSeriesField(spec) !== undefined
}

/**
 * Keep `yFields` in step with the measure list: a new measure's alias is
 * added, a removed measure's alias is removed, and a renamed alias (same
 * position, new alias) is renamed in place. Single-series kinds keep at most
 * one Y field; when measures exist but nothing is plotted, the first alias is
 * selected so the chart stays valid for the server validator.
 */
export function syncChartYFields(
  spec: Pick<ChartSpec, 'type' | 'yFields'> & Partial<Pick<ChartSpec, 'xField' | 'seriesField'>>,
  prevMeasures: readonly MeasureExpr[],
  nextMeasures: readonly MeasureExpr[],
): string[] {
  const prevAliases = aliasesFor(prevMeasures)
  const nextAliases = aliasesFor(nextMeasures)
  const nextSet = new Set(nextAliases)
  const renames = new Map<string, string>()
  if (prevAliases.length === nextAliases.length) {
    prevAliases.forEach((alias, idx) => {
      if (alias !== nextAliases[idx]) renames.set(alias, nextAliases[idx])
    })
  }
  const kept: string[] = []
  for (const y of spec.yFields) {
    const mapped = renames.get(y) ?? y
    if (nextSet.has(mapped) && !kept.includes(mapped)) kept.push(mapped)
  }
  const prevSet = new Set(prevAliases)
  for (const alias of nextAliases) {
    if (prevSet.has(alias) || renames.size > 0) continue
    if (!kept.includes(alias)) kept.push(alias)
  }
  return limitChartYFields(spec.type, kept, nextAliases, { xField: spec.xField, seriesField: spec.seriesField })
}

/** Apply the single-series limit (incl. a "Stack by" chart) and the "at least one series" default. */
export function limitChartYFields(
  type: ChartType,
  yFields: readonly string[],
  aliases: readonly string[],
  options: { xField?: string; seriesField?: string } = {},
): string[] {
  const available = new Set(aliases)
  const valid = yFields.filter((y) => available.has(y))
  const single = plotsOneMeasure({ type, xField: options.xField ?? '', seriesField: options.seriesField })
  if (single && valid.length > 1) return valid.slice(0, 1)
  if (valid.length === 0 && aliases.length > 0) return [aliases[0]]
  return valid
}

/**
 * Client mirror of `effectiveChartGroupBy`: with an explicit `groupBy`, the X
 * field must be one of its keys (the server validator rejects anything else),
 * so a stale X field falls back to the first group key.
 */
export function resolveChartXField(xField: string, groupBy: readonly string[], measureAliases: readonly string[] = []): string {
  if (groupBy.length === 0) return xField
  if (measureAliases.includes(xField)) return xField
  return groupBy.includes(xField) ? xField : groupBy[0]
}

export type ChartFormatOptions = {
  /** Format one value of the column `key`; `row` is the source row when available. */
  formatValue?: (value: unknown, key: string, row?: Row) => string
  /** Human label of a Y series (measure alias). */
  seriesLabel?: (key: string) => string
  /** Localized name of the summed "Other" series of a "Stack by" chart. */
  otherSeriesLabel?: string
}

function uniqueLabels(keys: readonly string[], seriesLabel: (key: string) => string): Map<string, string> {
  const out = new Map<string, string>()
  const used = new Set<string>()
  for (const key of keys) {
    let label = seriesLabel(key) || key
    if (used.has(label)) label = `${label} (${key})`
    used.add(label)
    out.set(key, label)
  }
  return out
}

/**
 * Turn a raw render plan into a display plan: category (X) values are run
 * through `formatValue`, and series keys are renamed to their human labels so
 * the legend and tooltips show labels instead of aliases. Numeric scatter axes
 * stay numeric.
 */
export function formatChartRenderPlan(
  plan: ChartRenderPlan,
  rows: readonly Row[],
  spec: ChartSpec,
  options: ChartFormatOptions,
): ChartRenderPlan {
  const formatValue = options.formatValue
  const seriesLabel = options.seriesLabel ?? ((key: string) => key)
  if (plan.kind === 'funnel') {
    if (!formatValue) return plan
    return { ...plan, data: buildFunnelData(spec, rows, (value, row) => formatValue(value, spec.xField, row)) }
  }
  if (plan.kind === 'pie' || plan.kind === 'donut') {
    if (!formatValue) return plan
    const valueKey = spec.yFields[0]
    const data: Array<{ name: string; value: number }> = []
    for (const row of rows) {
      const raw = readFieldValue(row, valueKey ?? '')
      const num = coerceNumber(raw)
      if (num === undefined) continue
      data.push({ name: formatValue(readFieldValue(row, spec.xField), spec.xField, row), value: num })
    }
    return valueKey ? { ...plan, data } : plan
  }
  if (plan.kind === 'scatter') {
    const groupKey = plan.groupKey
    // A series per group is named by its group value: show the value's label (dictionary entry, FK name).
    const groupLabel = (name: string): string => {
      if (!groupKey || !formatValue) return name
      const row = rows.find((r) => String(readFieldValue(r, groupKey) ?? '∅') === name)
      return row ? formatValue(readFieldValue(row, groupKey), groupKey, row) || name : name
    }
    return {
      ...plan,
      series: plan.series.map((s) => ({ ...s, name: s.name === plan.yField ? seriesLabel(s.name) || s.name : groupLabel(s.name) })),
    }
  }
  if (plan.kind === 'combo') {
    const data = plan.data.map((row, idx) => ({
      ...row,
      [plan.index]: formatValue ? formatValue(row[plan.index], plan.index, rows[idx]) : row[plan.index],
    }))
    const labels = uniqueLabels(plan.series.map((s) => s.key), seriesLabel)
    return { ...plan, data, series: plan.series.map((s) => ({ ...s, label: labels.get(s.key) ?? s.label })) }
  }
  if (plan.kind === 'bar' || plan.kind === 'line' || plan.kind === 'area') {
    if (plan.pivot) return formatPivotPlan(plan, plan.pivot, rows, formatValue, options.otherSeriesLabel ?? 'Other')
    return formatWidePlan(plan, rows, formatValue, seriesLabel)
  }
  return plan
}

/** Display plan of a "Stack by" chart: series named by their formatted values (enum / FK labels), X values formatted. */
function formatPivotPlan(
  plan: Extract<ChartRenderPlan, { kind: 'bar' | 'line' | 'area' }>,
  pivot: ChartSeriesPivot,
  rows: readonly Row[],
  formatValue: ChartFormatOptions['formatValue'],
  otherLabel: string,
): ChartRenderPlan {
  const sampleBySeries = new Map<string, Row>()
  const sampleByX = new Map<string, Row>()
  for (const row of rows) {
    const seriesKey = seriesValueKey(readFieldValue(row, pivot.field))
    if (!sampleBySeries.has(seriesKey)) sampleBySeries.set(seriesKey, row)
    const xKey = seriesValueKey(readFieldValue(row, plan.index))
    if (!sampleByX.has(xKey)) sampleByX.set(xKey, row)
  }
  const entryByKey = new Map(pivot.series.map((entry) => [entry.key, entry]))
  const nameOf = (key: string): string => {
    const entry = entryByKey.get(key)
    if (!entry) return key
    if (entry.other) return otherLabel
    if (formatValue) return formatValue(entry.value, pivot.field, sampleBySeries.get(seriesValueKey(entry.value)))
    return entry.value === null || entry.value === undefined ? '' : String(entry.value)
  }
  const labels = uniqueLabels(plan.categories, nameOf)
  const data = plan.data.map((row) => {
    const xValue = row[plan.index]
    const projected: Row = {
      [plan.index]: formatValue ? formatValue(xValue, plan.index, sampleByX.get(seriesValueKey(xValue))) : xValue,
    }
    for (const key of plan.categories) projected[labels.get(key) ?? key] = row[key]
    return projected
  })
  return { ...plan, data, categories: plan.categories.map((key) => labels.get(key) ?? key) }
}

function formatWidePlan(
  plan: Extract<ChartRenderPlan, { kind: 'bar' | 'line' | 'area' }>,
  rows: readonly Row[],
  formatValue: ChartFormatOptions['formatValue'],
  seriesLabel: (key: string) => string,
): ChartRenderPlan {
  const labels = uniqueLabels(plan.categories, seriesLabel)
  const data = plan.data.map((row, idx) => {
    const projected: Row = {
      [plan.index]: formatValue ? formatValue(row[plan.index], plan.index, rows[idx]) : row[plan.index],
    }
    for (const key of plan.categories) projected[labels.get(key) ?? key] = row[key]
    return projected
  })
  return { ...plan, data, categories: plan.categories.map((key) => labels.get(key) ?? key) }
}
