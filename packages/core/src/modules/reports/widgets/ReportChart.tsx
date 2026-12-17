"use client"

import * as React from 'react'
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  LabelList,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { BarChart3 } from 'lucide-react'
import {
  FunnelChart,
  PieChart,
  ScatterChart,
  type ScatterSeries,
} from '@open-mercato/ui/backend/charts'
import { resolveChartColor } from '@open-mercato/ui/backend/charts/ChartUtils'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useOptionalLocale, useOptionalT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import type { ColumnFormats, ReportColumnDescriptor } from '@open-mercato/shared/modules/reports/dsl'
import {
  buildChartRenderPlan,
  chartColorName,
  chartPaletteFor,
  formatChartRenderPlan,
  isChartPlanEmpty,
  shouldShowDataLabels,
  truncateAxisLabel,
  type ChartRenderPlan,
  type ChartSpec,
  type DataLabelsMode,
} from '../lib/chart-spec'
import type { Row } from '../lib/aggregator'
import { columnHeaderLabel, findColumn, formatReportValue } from '../lib/format'

function asChartData<T>(rows: readonly Row[]): T[] {
  // The chart wrappers expect Record<string, string | number | null | undefined>; the
  // upstream helpers in chart-spec.ts already coerce values to that shape, so the cast
  // is sound at runtime.
  return rows as unknown as T[]
}

/**
 * Series of a combo chart drawn against a second (right) Y axis: its line and area
 * series, when the measures do not share one format (an amount and a count) and
 * the chart also has bars. Empty for every other chart.
 */
export function comboSecondaryAxisKeys(
  kind: string,
  series: ReadonlyArray<{ key: string; kind: 'bar' | 'line' | 'area' }>,
  sharedFormatting: boolean,
): Set<string> {
  if (kind !== 'combo' || sharedFormatting) return new Set()
  const others = series.filter((s) => s.kind !== 'bar')
  if (others.length === 0 || others.length === series.length) return new Set()
  return new Set(others.map((s) => s.key))
}

export type ReportChartProps = {
  /** Persisted chart specification (from definition.chart). */
  spec: ChartSpec
  /** Aggregated rows produced by the executor. Pass an empty array to show the empty state. */
  rows: readonly Row[]
  /** The report's group keys (`definition.groupBy`); a scatter with a measure on X plots one series per group. */
  groupBy?: readonly string[]
  /** Optional chart title rendered above the plot. */
  title?: string
  loading?: boolean
  error?: string | null
  /** Override the empty-state copy. */
  emptyMessage?: string
  /** Wrapper class for the chart host. */
  className?: string
  /** Column descriptors from the run response `meta.columns`; drive axis, tooltip and legend formatting. */
  columns?: readonly ReportColumnDescriptor[]
  /** Per-report format overrides (`definition.columnFormats`). */
  columnFormats?: ColumnFormats
  /** Human labels for Y series keyed by measure alias (legend + tooltip). */
  seriesLabels?: Readonly<Record<string, string>>
  /** Value labels on the marks: `auto` (default) labels a single bar series with few points. */
  dataLabels?: DataLabelsMode
  /** Plot height in px for bar / line / area / combo charts. */
  height?: number
  /** Flat `id → label` map from `meta.fkLabels`; FK x-axis / series values render as names. */
  fkLabels?: Readonly<Record<string, string>>
  /** Drill-down (dashboards): called with the clicked x-axis value of a bar / line / area chart. */
  onPointClick?: (xValue: string | number) => void
}

function sameFormatting(a: ReportColumnDescriptor, b: ReportColumnDescriptor): boolean {
  return a.kind === b.kind && a.currency === b.currency && JSON.stringify(a.format ?? {}) === JSON.stringify(b.format ?? {})
}

type SeriesMark = { key: string; alias: string; label: string; kind: 'bar' | 'line' | 'area'; stackId?: string; color: string }

type CartesianModel = {
  index: string
  data: Row[]
  series: SeriesMark[]
  showLegend: boolean
}

/**
 * The x value a chart point click drills on: the stored value from the raw plan, not the
 * displayed one, which holds the formatted label (FK name, dictionary label, date) and
 * matches nothing in a filter. Display data is mapped from the raw data, so indexes match.
 */
export function chartDrillValue(
  raw: { index: string; data: ReadonlyArray<Record<string, unknown>> },
  activeIndex: number | string | null | undefined,
): string | number | undefined {
  const index = Number(activeIndex)
  const point = activeIndex !== null && activeIndex !== undefined && Number.isInteger(index) ? raw.data[index] : undefined
  const value = point?.[raw.index]
  return typeof value === 'string' || typeof value === 'number' ? value : undefined
}

function cartesianModel(
  raw: Extract<ChartRenderPlan, { kind: 'bar' | 'line' | 'area' | 'combo' }>,
  display: ChartRenderPlan,
  palette: readonly string[],
): CartesianModel | null {
  const colorAt = (idx: number) => resolveChartColor(chartColorName(palette, idx), idx)
  if (raw.kind === 'combo' && display.kind === 'combo') {
    return {
      index: display.index,
      data: display.data,
      series: display.series.map((s, idx) => ({
        key: s.key,
        alias: s.key,
        label: s.label,
        kind: s.kind,
        stackId: s.stackId,
        color: colorAt(idx),
      })),
      showLegend: display.showLegend !== false && display.series.length > 1,
    }
  }
  if (raw.kind !== 'combo' && (display.kind === 'bar' || display.kind === 'line' || display.kind === 'area')) {
    const kind = raw.kind
    return {
      index: display.index,
      data: display.data,
      series: display.categories.map((key, idx) => ({
        key,
        // A "Stack by" series is a value of the series field; its numbers are the one Y measure.
        alias: raw.pivot ? raw.pivot.valueField : raw.categories[idx] ?? key,
        label: key,
        kind,
        stackId: raw.stacked && kind !== 'line' ? 'report-stack' : undefined,
        color: colorAt(idx),
      })),
      showLegend: display.showLegend !== false && display.categories.length > 1,
    }
  }
  return null
}

type TooltipEntry = { dataKey?: unknown; name?: unknown; value?: unknown; color?: string }

function ReportChartTooltip({
  active,
  payload,
  label,
  formatSeries,
  labelOf,
}: {
  active?: boolean
  payload?: readonly TooltipEntry[]
  label?: string | number
  formatSeries: (value: unknown, dataKey: string) => string
  labelOf: (dataKey: string) => string
}) {
  if (!active || !payload || payload.length === 0) return null
  return (
    <div className="rounded-lg border border-border bg-popover px-3 py-2 text-popover-foreground shadow-md">
      {label !== undefined && label !== '' ? <div className="mb-1 text-sm font-medium">{String(label)}</div> : null}
      <div className="flex flex-col gap-1">
        {payload.map((item, idx) => {
          const dataKey = String(item.dataKey ?? item.name ?? '')
          return (
            <div key={`${dataKey}-${idx}`} className="flex items-center justify-between gap-6">
              <div className="flex items-center gap-2">
                <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
                <span className="text-sm text-muted-foreground">{labelOf(dataKey)}</span>
              </div>
              <span className="text-sm font-medium tabular-nums">{formatSeries(item.value, dataKey)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function ChartState({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('flex h-48 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border bg-muted/30 px-4 text-center', className)}>
      {children}
    </div>
  )
}

const AXIS_TICK = { fontSize: 11, fill: 'var(--muted-foreground)' }
/** Below this plot height a funnel uses one-line step labels. */
const FUNNEL_COMPACT_HEIGHT = 200

/**
 * Discriminating adapter over `spec.type`. Bar / line / area / combo render a
 * styled composed chart (DS palette via `resolveChartColor`, rounded bars,
 * subtle grid, formatted tooltips, optional data labels); pie / donut /
 * scatter delegate to the `@open-mercato/ui/backend/charts` wrappers.
 */
export function ReportChart({
  spec,
  rows,
  groupBy,
  title,
  loading,
  error,
  emptyMessage,
  className,
  columns,
  columnFormats,
  seriesLabels,
  dataLabels = 'auto',
  height = 320,
  onPointClick,
  fkLabels,
}: ReportChartProps) {
  const locale = useOptionalLocale() ?? 'en'
  const translate = useOptionalT()
  const translateFn = React.useMemo(
    () => (translate ? (labelKey: string, fallback: string) => translate(labelKey, fallback) : undefined),
    [translate],
  )
  const formatValue = React.useCallback(
    (value: unknown, key: string, row?: Row) =>
      formatReportValue(value, findColumn(columns, key), {
        locale,
        translate: translateFn,
        row,
        override: columnFormats?.[key],
        fkLabels,
      }),
    [columnFormats, columns, fkLabels, locale, translateFn],
  )
  const seriesOrder = React.useMemo(
    () => (spec.seriesField ? findColumn(columns, spec.seriesField)?.definedOrder : undefined),
    [columns, spec.seriesField],
  )
  const rawPlan = React.useMemo(() => buildChartRenderPlan(spec, rows, { groupBy, seriesOrder }), [groupBy, rows, seriesOrder, spec])
  const otherSeriesLabel = translate ? translate('reports.chart.otherSeries', 'Other') : 'Other'
  const plan = React.useMemo(() => {
    if (!columns || columns.length === 0) {
      return formatChartRenderPlan(rawPlan, rows, spec, { otherSeriesLabel })
    }
    return formatChartRenderPlan(rawPlan, rows, spec, {
      formatValue,
      // Without explicit labels (dashboard tiles, embeds) a series is named by its column header, not its alias.
      seriesLabel: (key) => seriesLabels?.[key] ?? columnHeaderLabel(key, findColumn(columns, key), translateFn ?? ((_labelKey: string, fallback: string) => fallback)),
      otherSeriesLabel,
    })
  }, [columns, formatValue, otherSeriesLabel, rawPlan, rows, seriesLabels, spec, translateFn])
  const palette = React.useMemo(() => chartPaletteFor(spec), [spec])
  const sharedYColumn = React.useMemo(() => {
    const yColumns = spec.yFields.map((key) => findColumn(columns, key)).filter((c): c is ReportColumnDescriptor => !!c)
    if (yColumns.length === 0 || yColumns.length !== spec.yFields.length) return undefined
    const first = yColumns[0]
    return yColumns.every((c) => sameFormatting(c, first)) ? first : undefined
  }, [columns, spec.yFields])
  const valueFormatter = React.useMemo(() => {
    if (!sharedYColumn) return undefined
    return (value: number) => formatValue(value, sharedYColumn.key)
  }, [formatValue, sharedYColumn])
  const compactNumber = React.useMemo(
    () => new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }),
    [locale],
  )
  const axisFormatter = React.useCallback(
    (value: number) => {
      if (sharedYColumn) {
        return formatReportValue(value, sharedYColumn, {
          locale,
          translate: translateFn,
          override: { ...(columnFormats?.[sharedYColumn.key] ?? {}), compact: true },
        })
      }
      return Number.isFinite(value) ? compactNumber.format(value) : String(value)
    },
    [columnFormats, compactNumber, locale, sharedYColumn, translateFn],
  )

  /** Compact tick label of any column (the scatter X axis has its own column). */
  const compactAxisValue = React.useCallback(
    (value: number, key: string) => {
      const column = findColumn(columns, key)
      if (!column) return Number.isFinite(value) ? compactNumber.format(value) : String(value)
      return formatReportValue(value, column, { locale, translate: translateFn, override: { ...(columnFormats?.[key] ?? {}), compact: true } })
    },
    [columnFormats, columns, compactNumber, locale, translateFn],
  )

  const emptyCopy = emptyMessage ?? (translate ? translate('reports.chart.empty', 'No data to chart yet.') : 'No data to chart yet.')
  const heading = title ? <h3 className="mb-3 text-sm font-medium text-foreground">{title}</h3> : null

  if (error) {
    return (
      <div className={className}>
        {heading}
        <ChartState>
          <p className="text-sm text-status-error-text">{error}</p>
        </ChartState>
      </div>
    )
  }
  if (loading) {
    return (
      <div className={className}>
        {heading}
        <div className="flex h-48 items-center justify-center">
          <Spinner className="size-6 text-muted-foreground" />
        </div>
      </div>
    )
  }
  if (isChartPlanEmpty(plan)) {
    return (
      <div className={className} data-testid="report-chart-empty">
        {heading}
        <ChartState>
          <BarChart3 className="size-6 text-muted-foreground" aria-hidden />
          <p className="text-sm text-muted-foreground">{emptyCopy}</p>
        </ChartState>
      </div>
    )
  }

  const paletteColors = plan.kind === 'pie' || plan.kind === 'donut'
    ? plan.data.map((_, idx) => chartColorName(palette, idx))
    : []

  if (plan.kind === 'pie' || plan.kind === 'donut') {
    // `PieChart` draws a donut unless told otherwise, so the variant is explicit.
    return (
      <div className={className}>
        {heading}
        <PieChart
          variant={plan.kind}
          data={plan.data}
          colors={paletteColors}
          emptyMessage={emptyCopy}
          valueFormatter={valueFormatter}
          showTooltip
        />
      </div>
    )
  }
  if (plan.kind === 'funnel') {
    const percentFormat = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 })
    return (
      <div className={className} data-testid="report-chart">
        {heading}
        <FunnelChart
          data={plan.data}
          colors={plan.data.map((_, idx) => chartColorName(palette, idx))}
          valueFormatter={valueFormatter ?? ((value: number) => value.toLocaleString(locale))}
          percentFormatter={(ratio) => (ratio === null ? '—' : percentFormat.format(ratio))}
          ofFirstLabel={translate ? translate('reports.chart.funnel.ofFirst', 'of first') : 'of first'}
          ofPreviousLabel={translate ? translate('reports.chart.funnel.ofPrevious', 'of previous') : 'of previous'}
          showLegend={plan.showLegend !== false}
          height={height}
          compact={height < FUNNEL_COMPACT_HEIGHT}
          emptyMessage={emptyCopy}
        />
      </div>
    )
  }
  if (plan.kind === 'scatter') {
    const series: ScatterSeries[] = plan.series.map((s, idx) => ({
      name: s.name,
      data: asChartData(s.data),
      color: resolveChartColor(chartColorName(palette, idx), idx),
    }))
    return (
      <div className={className}>
        {heading}
        <ScatterChart
          series={series}
          xField={plan.xField}
          yField={plan.yField}
          emptyMessage={emptyCopy}
          valueFormatter={valueFormatter}
          xValueFormatter={(value: number) => formatValue(value, plan.xField)}
          xTickFormatter={(value: number) => compactAxisValue(value, plan.xField)}
          yTickFormatter={axisFormatter}
          xAxisLabel={spec.xAxisLabel?.trim() || undefined}
          yAxisLabel={spec.yAxisLabel?.trim() || undefined}
          showLegend={plan.showLegend}
        />
      </div>
    )
  }

  const cartesianPlan = rawPlan.kind === 'bar' || rawPlan.kind === 'line' || rawPlan.kind === 'area' || rawPlan.kind === 'combo'
    ? rawPlan
    : null
  if (!cartesianPlan) return null
  const model = cartesianModel(cartesianPlan, plan, palette)
  const xAxisTitle = spec.xAxisLabel?.trim() || undefined
  const yAxisTitle = spec.yAxisLabel?.trim() || undefined
  if (!model) return null

  const labelByKey = new Map(model.series.map((s) => [s.key, s.label]))
  const aliasByKey = new Map(model.series.map((s) => [s.key, s.alias]))
  const formatSeries = (value: unknown, dataKey: string): string => {
    const alias = aliasByKey.get(dataKey) ?? dataKey
    if (findColumn(columns, alias)) return formatValue(value, alias)
    return typeof value === 'number' ? value.toLocaleString(locale) : String(value ?? '')
  }
  const barSeries = model.series.filter((s) => s.kind === 'bar')
  // A combo whose measures are formatted differently (an amount and a count) puts its
  // line / area series on a second Y axis, so the smaller measure is not flattened at zero.
  const secondaryKeys = comboSecondaryAxisKeys(cartesianPlan.kind, model.series, !!sharedYColumn)
  const primaryAlias = model.series.find((s) => !secondaryKeys.has(s.key))?.alias
  const secondaryAlias = model.series.find((s) => secondaryKeys.has(s.key))?.alias
  const primaryAxisFormatter = secondaryKeys.size > 0 && primaryAlias ? (value: number) => compactAxisValue(value, primaryAlias) : axisFormatter
  const axisIdOf = (key: string) => (secondaryKeys.has(key) ? 'secondary' : 'primary')
  const showLabels = shouldShowDataLabels(dataLabels, {
    kind: cartesianPlan.kind,
    pointCount: model.data.length,
    seriesCount: model.series.length,
    stacked: cartesianPlan.kind === 'combo' ? false : cartesianPlan.stacked,
  })
  const denseX = model.data.length > 8
  const topSeriesByStack = new Map<string, string>()
  for (const s of barSeries) topSeriesByStack.set(s.stackId ?? s.key, s.key)

  return (
    <div className={className} data-testid="report-chart">
      {heading}
      <div className="w-full" style={{ height }}>
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            data={model.data}
            onClick={onPointClick ? (state: { activeTooltipIndex?: number | string | null } | null) => {
              const value = chartDrillValue(cartesianPlan, state?.activeTooltipIndex)
              if (value !== undefined) onPointClick(value)
            } : undefined}
            style={onPointClick ? { cursor: 'pointer' } : undefined}
            margin={{ top: showLabels ? 24 : 12, right: 16, left: 4, bottom: denseX ? 24 : 4 }}
            barCategoryGap={model.data.length <= 4 ? '30%' : '18%'}
          >
            <CartesianGrid vertical={false} strokeDasharray="4 4" stroke="var(--border)" />
            <XAxis
              dataKey={model.index}
              tickLine={false}
              axisLine={{ stroke: 'var(--border)' }}
              tick={AXIS_TICK}
              tickMargin={8}
              interval={denseX ? 'preserveStartEnd' : 0}
              angle={denseX ? -30 : 0}
              textAnchor={denseX ? 'end' : 'middle'}
              height={(denseX ? 56 : 32) + (xAxisTitle ? 20 : 0)}
              tickFormatter={(value: unknown) => truncateAxisLabel(value)}
              {...(xAxisTitle ? { label: { value: xAxisTitle, position: 'insideBottom' as const, offset: 0, className: 'fill-muted-foreground text-xs font-medium' } } : {})}
            />
            {secondaryKeys.size > 0 && secondaryAlias ? (
              <YAxis
                yAxisId="secondary"
                orientation="right"
                tickLine={false}
                axisLine={false}
                tick={AXIS_TICK}
                width={48}
                tickFormatter={(value: number) => compactAxisValue(value, secondaryAlias)}
              />
            ) : null}
            <YAxis
              yAxisId="primary"
              tickLine={false}
              axisLine={false}
              tick={AXIS_TICK}
              width={64 + (yAxisTitle ? 20 : 0)}
              tickFormatter={primaryAxisFormatter}
              {...(yAxisTitle ? { label: { value: yAxisTitle, angle: -90, position: 'insideLeft' as const, style: { textAnchor: 'middle' }, className: 'fill-muted-foreground text-xs font-medium' } } : {})}
            />
            <Tooltip
              cursor={{ fill: 'var(--muted)', opacity: 0.5 }}
              content={(props) => (
                <ReportChartTooltip
                  active={props.active}
                  payload={props.payload as readonly TooltipEntry[] | undefined}
                  label={props.label as string | number | undefined}
                  formatSeries={formatSeries}
                  labelOf={(key) => labelByKey.get(key) ?? key}
                />
              )}
            />
            {model.showLegend ? (
              <Legend
                verticalAlign="top"
                align="right"
                iconType="circle"
                iconSize={8}
                height={32}
                wrapperStyle={{ fontSize: 12 }}
              />
            ) : null}
            {model.series.map((s) => {
              if (s.kind === 'bar') {
                const isTop = topSeriesByStack.get(s.stackId ?? s.key) === s.key
                return (
                  <Bar
                    key={s.key}
                    yAxisId={axisIdOf(s.key)}
                    dataKey={s.key}
                    name={s.label}
                    fill={s.color}
                    stackId={s.stackId}
                    radius={s.stackId && !isTop ? [0, 0, 0, 0] : [6, 6, 0, 0]}
                    maxBarSize={56}
                    isAnimationActive={false}
                  >
                    {showLabels ? (
                      <LabelList
                        dataKey={s.key}
                        position="top"
                        offset={6}
                        fill="var(--muted-foreground)"
                        fontSize={11}
                        formatter={(value: unknown) => formatSeries(value, s.key)}
                      />
                    ) : null}
                  </Bar>
                )
              }
              if (s.kind === 'area') {
                return (
                  <Area
                    key={s.key}
                    yAxisId={axisIdOf(s.key)}
                    type="monotone"
                    dataKey={s.key}
                    name={s.label}
                    stroke={s.color}
                    fill={s.color}
                    fillOpacity={0.15}
                    strokeWidth={2}
                    stackId={s.stackId}
                    isAnimationActive={false}
                  />
                )
              }
              return (
                <Line
                  key={s.key}
                  yAxisId={axisIdOf(s.key)}
                  type="monotone"
                  dataKey={s.key}
                  name={s.label}
                  stroke={s.color}
                  strokeWidth={2.5}
                  dot={model.data.length <= 24 ? { r: 3, strokeWidth: 0, fill: s.color } : false}
                  activeDot={{ r: 5 }}
                  connectNulls
                  isAnimationActive={false}
                >
                  {showLabels ? (
                    <LabelList
                      dataKey={s.key}
                      position="top"
                      offset={8}
                      fill="var(--muted-foreground)"
                      fontSize={11}
                      formatter={(value: unknown) => formatSeries(value, s.key)}
                    />
                  ) : null}
                </Line>
              )
            })}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}

export default ReportChart
