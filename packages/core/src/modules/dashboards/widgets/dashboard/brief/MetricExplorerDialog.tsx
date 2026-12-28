"use client"

import * as React from 'react'
import Link from 'next/link'
import { format } from 'date-fns/format'
import { ArrowRight, CalendarDays, Download } from 'lucide-react'
import type { DashboardDateRangeCompare, DashboardDateRangePreset } from '@open-mercato/shared/modules/dashboard/widgets'
import { serializeExport, type PreparedExport } from '@open-mercato/shared/lib/crud/exporters'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { BreakdownList, KpiCard, Sparkline, relativeChange } from '@open-mercato/ui/backend/charts'
import { formatGroupValueLabel } from '@open-mercato/ui/backend/dashboard/valueLabel'
import { useWidgetData } from '@open-mercato/ui/backend/dashboard/widgetData'
import { resolveDateRange } from '@open-mercato/ui/backend/date-range'
import { Alert, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { useWeekStartsOn } from '@open-mercato/ui/primitives/date-locale-settings'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import type { DateGranularity } from '../../../lib/aggregations'
import type { AnalyticsRecordsLink } from '@open-mercato/shared/modules/analytics'
import { buildRecordsHref } from '../../../lib/recordsLink'
import { fitBreakdownRows } from '../../../lib/fitBreakdownRows'
import { formatCurrency, formatCurrencyWithDecimals } from '../../../lib/formatters'
import { buildKpiBreakdownRequest, buildKpiRequest, buildKpiSeriesRequest, getKpiAutoGranularity, type KpiKey } from '../../../lib/kpiRequests'
import { resolveKpiSignal } from '../../../lib/kpiSignal'
import type { WidgetDataRequest, WidgetDataResponse } from '../../../services/widgetDataService'
import { comparisonLabelFor, comparisonRange, formatDayRange } from './PeriodSummary'

const logger = createLogger('dashboards').child({ component: 'metric-explorer' })

export type MetricExplorerRange = {
  from: string
  to: string
  compare: DashboardDateRangeCompare
  preset?: DashboardDateRangePreset | null
}

export type MetricExplorerDialogProps = {
  /** The metric to explore; `null` keeps the dialog closed. */
  metricKey: KpiKey | null
  title: string
  /** The range the dashboard (or the widget) currently shows; the dialog starts from it. */
  range: MetricExplorerRange
  onOpenChange: (open: boolean) => void
  /** Starts an investigation of the metric; offered only while the dialog shows the dashboard range. */
  onInvestigate?: () => void
  /** The list behind the metric, as its module declares it; without it the dialog offers no list link. */
  records?: AnalyticsRecordsLink | null
}

type RangeChoice = 'dashboard' | 'last_7_days' | 'last_30_days' | 'last_90_days' | 'this_year'

const PRESET_CHOICES: readonly Exclude<RangeChoice, 'dashboard'>[] = ['last_7_days', 'last_30_days', 'last_90_days', 'this_year']

function isPresetChoice(preset: DashboardDateRangePreset | null | undefined): preset is Exclude<RangeChoice, 'dashboard'> {
  return !!preset && (PRESET_CHOICES as readonly string[]).includes(preset)
}

const TIME = 'time'

/**
 * Tiles that sit inside another surface: a muted fill without a border, as in the insights widget. The
 * minimum height holds the tallest content (title, value, one caption line), so a tile never resizes.
 */
const INNER_TILE_CLASS = 'min-h-40 rounded-xl bg-muted/40 p-4'
/**
 * The chart and the breakdown share one panel whose height depends on the screen only, never on the data,
 * so the dialog keeps its size across periods and views. It gives up height before the dialog would scroll.
 */
const PANEL_CLASS = 'mb-3 mt-1 flex min-h-40 shrink grow-0 basis-72 flex-col overflow-hidden'
/** Breakdown rows that fit the panel at its full height. */
const PANEL_ROWS = 7
const PANEL_MIN_ROWS = 3
/** One breakdown row with the gap under it, in pixels: a text line, the bar and the list spacing. */
const PANEL_ROW_HEIGHT = 42
const PANEL_ROW_GAP = 8
/** Averages cannot be summed, so their extra groups are counted instead of folded into a remainder row. */
const ADDITIVE: Record<KpiKey, boolean> = { revenue: true, orders: true, aov: false, new_customers: true }
const ORDER_DIMENSIONS = ['status', 'paymentStatus', 'fulfillmentStatus', 'channelId', 'customerEntityId'] as const

/** Fields each metric can be split by; they are the groupable fields of the entity behind it. */
const DIMENSIONS: Record<KpiKey, readonly string[]> = {
  revenue: ORDER_DIMENSIONS,
  orders: ORDER_DIMENSIONS,
  aov: ORDER_DIMENSIONS,
  new_customers: ['kind', 'status', 'lifecycleStage'],
}

const AXIS_LABELS = 5

function toFileSlug(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[łŁ]/g, 'l').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'export'
}

function downloadFile(filename: string, body: string, contentType: string): void {
  const href = URL.createObjectURL(new Blob([body], { type: contentType }))
  const anchor = document.createElement('a')
  anchor.href = href
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(href)
}

function resolveChoice(choice: RangeChoice, dashboard: MetricExplorerRange): MetricExplorerRange {
  if (choice === 'dashboard') return dashboard
  const resolved = resolveDateRange(choice)
  return { from: format(resolved.start, 'yyyy-MM-dd'), to: format(resolved.end, 'yyyy-MM-dd'), compare: dashboard.compare, preset: choice }
}

function formatBucket(date: Date, granularity: DateGranularity, locale?: string): string {
  const options: Intl.DateTimeFormatOptions = granularity === 'year'
    ? { year: 'numeric', timeZone: 'UTC' }
    : granularity === 'month' || granularity === 'quarter'
      ? { month: 'short', year: 'numeric', timeZone: 'UTC' }
      : { day: 'numeric', month: 'short', timeZone: 'UTC' }
  return new Intl.DateTimeFormat(locale, options).format(date)
}

function humanizeField(field: string): string {
  const words = field.replace(/Id$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

type Summary = { value: WidgetDataResponse; series: WidgetDataResponse }
type LoadResult<T> = { request: WidgetDataRequest; data: T | null }

/**
 * The deeper look at one metric, opened from any KPI tile: change the period without leaving, read the
 * value of every point on the chart, and split the number by status, channel or customer. It loads its
 * own data, so the tile that opens it only names the metric and the range it shows.
 */
export function MetricExplorerDialog({ metricKey, title, range, onOpenChange, onInvestigate, records }: MetricExplorerDialogProps) {
  return (
    <Dialog open={metricKey !== null} onOpenChange={onOpenChange}>
      <DialogContent size="xl">
        {metricKey ? (
          <MetricExplorer key={metricKey} metricKey={metricKey} title={title} dashboardRange={range} onInvestigate={onInvestigate} records={records} />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

type MetricExplorerProps = {
  metricKey: KpiKey
  title: string
  dashboardRange: MetricExplorerRange
  onInvestigate?: () => void
  records?: AnalyticsRecordsLink | null
}

function MetricExplorer({ metricKey, title, dashboardRange, onInvestigate, records }: MetricExplorerProps) {
  const t = useT()
  const locale = useLocale()
  const weekStartsOn = useWeekStartsOn()
  const fetchWidgetData = useWidgetData()
  const reportRef = React.useRef<HTMLAnchorElement>(null)
  const panelRef = React.useRef<HTMLDivElement>(null)
  const [panelRows, setPanelRows] = React.useState(PANEL_ROWS)
  React.useEffect(() => {
    const panel = panelRef.current
    if (!panel || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const fitting = Math.floor((panel.clientHeight + PANEL_ROW_GAP) / PANEL_ROW_HEIGHT)
      setPanelRows(Math.min(PANEL_ROWS, Math.max(PANEL_MIN_ROWS, fitting)))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(panel)
    return () => observer.disconnect()
  }, [])
  // The dashboard's own range gets its pill only when it is not one of the standard periods.
  const dashboardIsPreset = isPresetChoice(dashboardRange.preset)
  const [choice, setChoice] = React.useState<RangeChoice>(isPresetChoice(dashboardRange.preset) ? dashboardRange.preset : 'dashboard')
  const [dimension, setDimension] = React.useState<string>(TIME)
  const [summaryResult, setSummaryResult] = React.useState<LoadResult<Summary> | null>(null)
  const [breakdownResult, setBreakdownResult] = React.useState<LoadResult<WidgetDataResponse> | null>(null)

  const range = React.useMemo(() => resolveChoice(choice, dashboardRange), [choice, dashboardRange])
  const { from, to, compare } = range
  const { valueRequest, seriesRequest } = React.useMemo(() => ({
    valueRequest: buildKpiRequest(metricKey, { from, to, compare }),
    seriesRequest: buildKpiSeriesRequest(metricKey, { from, to, compare }),
  }), [compare, from, metricKey, to])
  const breakdownRequest = React.useMemo(() => dimension === TIME
    ? null
    : buildKpiBreakdownRequest(metricKey, { from, to, compare }, dimension),
  [compare, dimension, from, metricKey, to])

  // Match results during render so a new period can never export the previous period's data.
  const summary = summaryResult?.request === valueRequest ? summaryResult.data : undefined
  const breakdown = breakdownResult?.request === breakdownRequest ? breakdownResult.data : undefined
  const loading = summary === undefined
  const breakdownLoading = breakdownRequest !== null && breakdown === undefined
  const error = summary === null || breakdown === null ? t('dashboards.explorer.error') : null

  React.useEffect(() => {
    let cancelled = false
    setSummaryResult(null)
    Promise.all([
      fetchWidgetData<WidgetDataResponse>(valueRequest),
      fetchWidgetData<WidgetDataResponse>(seriesRequest),
    ])
      .then(([value, series]) => { if (!cancelled) setSummaryResult({ request: valueRequest, data: { value, series } }) })
      .catch((err) => {
        if (cancelled) return
        logger.error('Failed to load metric explorer data', { err })
        setSummaryResult({ request: valueRequest, data: null })
      })
    return () => { cancelled = true }
  }, [fetchWidgetData, seriesRequest, valueRequest, weekStartsOn])

  React.useEffect(() => {
    setBreakdownResult(null)
    if (!breakdownRequest) return
    let cancelled = false
    fetchWidgetData<WidgetDataResponse>(breakdownRequest)
      .then((response) => { if (!cancelled) setBreakdownResult({ request: breakdownRequest, data: response }) })
      .catch((err) => {
        if (cancelled) return
        logger.error('Failed to load metric breakdown', { err })
        setBreakdownResult({ request: breakdownRequest, data: null })
      })
    return () => { cancelled = true }
  }, [breakdownRequest, fetchWidgetData])

  const currency = summary?.value.metadata?.currency ?? null
  const formatValue = React.useCallback((value: number) => {
    if (metricKey === 'revenue') return formatCurrency(value, { locale, currency })
    if (metricKey === 'aov') return formatCurrencyWithDecimals(value, { locale, currency })
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value)
  }, [currency, locale, metricKey])

  const additive = ADDITIVE[metricKey]
  const buckets = React.useMemo(
    () => (summary ? resolveKpiSignal(summary.series, seriesRequest, { weekStartsOn, fillMissing: additive, t, formatValue }) : undefined),
    [additive, formatValue, seriesRequest, summary, t, weekStartsOn],
  )
  const values = React.useMemo(() => buckets?.values ?? [], [buckets])
  const signal = buckets?.signal
  const pointLabels = React.useMemo(() => buckets?.starts.map((start) => formatBucket(start, buckets.granularity, locale)) ?? [], [buckets, locale])
  const axisLabels = React.useMemo(() => {
    if (pointLabels.length === 0) return []
    const count = Math.min(AXIS_LABELS, pointLabels.length)
    if (count === 1) return [pointLabels[0]]
    return Array.from({ length: count }, (_, index) => pointLabels[Math.round((index * (pointLabels.length - 1)) / (count - 1))])
  }, [pointLabels])

  const total = summary?.value.value ?? null
  const previous = summary?.value.comparison?.value ?? null
  const deltaPct = total !== null ? relativeChange(total, previous) : null
  const unknownLabel = t('dashboards.analytics.labels.unknown')
  const breakdownRows = React.useMemo(() => breakdown
    ? breakdown.data.filter((item) => additive || item.value !== null).map((item, index) => ({
        key: String(item.groupKey ?? index),
        label: formatGroupValueLabel(item.groupLabel ?? item.groupKey, t, unknownLabel),
        value: item.value ?? 0,
      }))
    : null, [additive, breakdown, t, unknownLabel])
  const reportHref = buildRecordsHref(records, { from, to })
  const periodText = formatDayRange(from, to, locale)
  // Scale of the chart, top to bottom; the sparkline spans the same minimum and maximum (values plus the band).
  const scaleLabels = React.useMemo(() => {
    if (values.length < 2) return []
    const candidates = signal?.band ? [...values, signal.band.lower, signal.band.upper] : values
    const max = Math.max(...candidates)
    const min = Math.min(...candidates)
    const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 })
    return [max, (max + min) / 2, min].map((value) => compact.format(value))
  }, [locale, signal, values])
  const previousRange = comparisonRange(from, to, compare)
  // Plain numbers that put the total in context; nothing here is interpreted for the reader. The same three
  // tiles are always there, empty when a number is not available, so the dialog keeps its size.
  const formatAverage = metricKey === 'revenue' || metricKey === 'aov'
    ? formatValue
    : (value: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value)
  const completeStart = buckets?.completeStartIndex ?? 0
  const completeEnd = completeStart + (buckets?.completeCount ?? 0)
  const completeValues = values.slice(completeStart, completeEnd)
  const hasSeries = completeValues.length > 1
  const granularity = buckets?.granularity ?? getKpiAutoGranularity(range)
  // The arithmetic mean of the complete buckets; the band's centre line can be a different statistic.
  const average = hasSeries ? completeValues.reduce((sum, value) => sum + value, 0) / completeValues.length : null
  const peakIndex = hasSeries ? completeValues.reduce((best, value, index) => (value > completeValues[best] ? index : best), 0) : -1
  const hasPeak = peakIndex >= 0 && completeValues[peakIndex] > 0
  const facts: Array<{ key: string; label: string; value: number | null; note?: string; format?: (value: number) => string }> = [
    {
      key: 'previous',
      label: t('dashboards.explorer.facts.previous'),
      value: previousRange ? previous : null,
      note: previous !== null && previousRange ? formatDayRange(previousRange.from, previousRange.to, locale) : undefined,
    },
    {
      key: 'average',
      label: t('dashboards.explorer.facts.average', { granularity: t(`dashboards.widgets.brief.granularity.${granularity}`) }),
      value: average,
      format: formatAverage,
    },
    {
      key: 'peak',
      label: t('dashboards.explorer.facts.peak'),
      value: hasPeak ? completeValues[peakIndex] : null,
      note: hasPeak ? pointLabels[completeStart + peakIndex] : undefined,
    },
  ]
  const truncated = breakdown?.metadata.truncated === true
  const truncatedTotal = truncated && additive ? breakdown.value ?? total ?? undefined : undefined
  const limitedExport = truncated && truncatedTotal === undefined
  const remainderLabel = t('dashboards.analytics.labels.other')
  const fittedBreakdown = breakdownRows
    ? fitBreakdownRows(breakdownRows, panelRows, { additive, remainderLabel, truncatedTotal })
    : null

  const dimensionLabel = dimension === TIME ? t('dashboards.explorer.dimension.time') : t(`dashboards.catalog.fields.${dimension}`, humanizeField(dimension))
  // Exports what is on screen: the open period and view, with raw numbers so a spreadsheet can sum them.
  const exportData = React.useMemo<PreparedExport | null>(() => {
    if (!summary || error || breakdownLoading) return null
    const currencyColumn = currency ? [{ field: 'currency', header: t('dashboards.explorer.export.columns.currency') }] : []
    if (dimension === TIME) {
      if (!buckets || values.length === 0) return null
      return {
        columns: [{ field: 'date', header: t('dashboards.explorer.export.columns.date') }, { field: 'value', header: title }, ...currencyColumn],
        rows: values.map((value, index) => ({ date: buckets.starts[index]?.toISOString().slice(0, 10) ?? '', value, ...(currency ? { currency } : {}) })),
      }
    }
    if (!breakdownRows || breakdownRows.length === 0) return null
    const rows = truncatedTotal !== undefined
      ? fitBreakdownRows(breakdownRows, breakdownRows.length + 1, { additive, remainderLabel, truncatedTotal }).rows
      : breakdownRows
    const sum = rows.reduce((acc, row) => acc + row.value, 0)
    const showShare = additive && !limitedExport && sum > 0
    return {
      columns: [
        { field: 'group', header: dimensionLabel },
        { field: 'value', header: title },
        ...(showShare ? [{ field: 'share', header: t('dashboards.explorer.export.columns.share') }] : []),
        ...currencyColumn,
      ],
      rows: rows.map((row) => ({
        group: row.label,
        value: row.value,
        ...(showShare ? { share: Math.round((row.value / sum) * 1000) / 10 } : {}),
        ...(currency ? { currency } : {}),
      })),
    }
  }, [additive, breakdownLoading, breakdownRows, buckets, currency, dimension, dimensionLabel, error, limitedExport, remainderLabel, summary, t, title, truncatedTotal, values])

  const handleExport = () => {
    if (!exportData) return
    const serialized = serializeExport(exportData, 'csv')
    const filename = `${toFileSlug(title)}-${toFileSlug(dimensionLabel)}-${from}_${to}.${serialized.fileExtension}`
    downloadFile(filename, serialized.body, serialized.contentType)
    flash(t('dashboards.explorer.export.done', { filename }), 'success')
  }

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      reportRef.current?.click()
    }
  }

  return (
    <div className="contents" onKeyDown={handleKeyDown}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="sr-only">{periodText}</DialogDescription>
      </DialogHeader>
      <div className="mt-3 flex shrink-0 flex-wrap items-center justify-end gap-x-4 gap-y-2">
        <SegmentedControl size="sm" value={choice} onValueChange={(next) => setChoice(next as RangeChoice)} aria-label={t('dashboards.explorer.rangeLabel')}>
          {dashboardIsPreset ? null : (
            <SegmentedControlItem value="dashboard" aria-label={t('dashboards.explorer.range.dashboard')} title={t('dashboards.explorer.range.dashboard')}>
              <CalendarDays className="size-3.5" aria-hidden="true" />
            </SegmentedControlItem>
          )}
          {PRESET_CHOICES.map((option) => (
            <SegmentedControlItem key={option} value={option} aria-label={t(`dashboard.v2.dateRange.preset.${option}`)} title={t(`dashboard.v2.dateRange.preset.${option}`)}>
              {t(`dashboards.explorer.range.short.${option}`)}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>

      <div className="mt-4 grid shrink-0 grid-cols-2 gap-3 lg:grid-cols-4" data-slot="metric-facts">
        <KpiCard
          appearance="minimal"
          className={INNER_TILE_CLASS}
          title={t('dashboards.explorer.facts.current')}
          value={total}
          loading={loading && total === null}
          formatValue={formatValue}
          delta={deltaPct !== null ? { value: Math.round(Math.abs(deltaPct) * 1000) / 10, direction: deltaPct > 0 ? 'up' : deltaPct < 0 ? 'down' : 'unchanged' } : undefined}
          comparisonLabel={deltaPct !== null ? comparisonLabelFor(compare, range.preset, t) : undefined}
        />
        {facts.map((fact) => (
          <KpiCard key={fact.key} appearance="minimal" className={INNER_TILE_CLASS} title={fact.label} value={fact.value} formatValue={fact.format ?? formatValue} comparisonLabel={fact.note} />
        ))}
      </div>

      <div className="mt-4 flex shrink-0 flex-wrap items-center justify-end gap-2">
        <Select value={dimension} onValueChange={setDimension}>
          <SelectTrigger size={32} className="w-auto min-w-40 sm:hidden" aria-label={t('dashboards.explorer.dimensionLabel')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={TIME}>{t('dashboards.explorer.dimension.time')}</SelectItem>
            {DIMENSIONS[metricKey].map((field) => (
              <SelectItem key={field} value={field}>{t(`dashboards.explorer.dimension.${field}`, humanizeField(field))}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <SegmentedControl size="sm" className="hidden sm:inline-flex" value={dimension} onValueChange={setDimension} aria-label={t('dashboards.explorer.dimensionLabel')}>
          <SegmentedControlItem value={TIME}>{t('dashboards.explorer.dimension.time')}</SegmentedControlItem>
          {DIMENSIONS[metricKey].map((field) => (
            <SegmentedControlItem key={field} value={field} title={t(`dashboards.catalog.fields.${field}`, humanizeField(field))}>
              {t(`dashboards.explorer.dimension.${field}`, humanizeField(field))}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <IconButton type="button" variant="outline" size="sm" disabled={!exportData} aria-label={t('dashboards.explorer.export.label')} title={t('dashboards.explorer.export.label')} onClick={handleExport}>
          <Download className="size-4" aria-hidden="true" />
        </IconButton>
      </div>

      <div ref={panelRef} className={PANEL_CLASS} data-slot="metric-panel">
        {error ? (
          <Alert status="error" style="lighter"><AlertTitle>{error}</AlertTitle></Alert>
        ) : dimension === TIME ? (
          values.length > 1 ? (
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              <div className="flex min-h-0 flex-1 gap-3">
                <div className="flex shrink-0 flex-col justify-between pb-6 pt-0.5 text-right text-xs tabular-nums text-muted-foreground" aria-hidden="true">
                  {scaleLabels.map((label, index) => <span key={`${label}-${index}`}>{label}</span>)}
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="relative min-h-0 flex-1">
                    <div className="pointer-events-none absolute inset-0 flex flex-col justify-between" aria-hidden="true">
                      <span className="border-t border-border" />
                      <span className="border-t border-border" />
                      <span className="border-t border-border" />
                    </div>
                    <div className="absolute inset-0">
                      <Sparkline
                        values={values}
                        band={signal?.band}
                        completeCount={completeEnd}
                        highlightIndexes={signal?.highlightIndexes}
                        pointLabels={pointLabels}
                        formatValue={formatValue}
                        width={720}
                        height={220}
                        className="size-full text-chart-1"
                        ariaLabel={title}
                      />
                    </div>
                  </div>
                  <div className="flex justify-between text-xs tabular-nums text-muted-foreground" aria-hidden="true">
                    {axisLabels.map((label, index) => <span key={`${label}-${index}`}>{label}</span>)}
                  </div>
                </div>
              </div>
              <ul className="flex flex-wrap gap-x-5 gap-y-2 pt-2 text-xs text-muted-foreground">
                <li className="flex items-center gap-2"><span className="h-0.5 w-5 rounded-full bg-chart-1" aria-hidden="true" />{t('dashboards.widgets.brief.detail.legendValue')}</li>
                {signal?.band && signal.band.upper > signal.band.lower ? (
                  <li className="flex items-center gap-2">
                    <span className="h-3 w-5 rounded-sm bg-chart-1/15" aria-hidden="true" />
                    {t('dashboards.widgets.brief.detail.legendBand')}
                    <span className="tabular-nums text-foreground">{formatValue(signal.band.lower)} – {formatValue(signal.band.upper)}</span>
                  </li>
                ) : null}
                {signal?.highlightIndexes?.length ? <li className="flex items-center gap-2"><span className="size-2.5 rounded-full bg-chart-1" aria-hidden="true" />{t('dashboards.widgets.brief.detail.legendSignal')}</li> : null}
                {completeEnd < values.length ? (
                  <li className="flex items-center gap-2"><span className="w-5 border-t-2 border-dotted border-chart-1" aria-hidden="true" />{t('dashboards.widgets.brief.detail.legendInProgress')}</li>
                ) : null}
              </ul>
            </div>
          ) : (
            <p className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
              {loading ? <Spinner className="size-5" /> : t('dashboards.explorer.noData')}
            </p>
          )
        ) : fittedBreakdown && fittedBreakdown.rows.length > 0 ? (
          <div className="space-y-2">
            <BreakdownList rows={fittedBreakdown.rows} sort={false} showShare={additive && !limitedExport} formatValue={formatValue} locale={locale} />
            {limitedExport ? (
              <p className="text-sm text-muted-foreground">{t('dashboards.explorer.limited', { count: breakdownRows?.length ?? 0 })}</p>
            ) : fittedBreakdown.hidden > 0 ? <p className="text-base text-muted-foreground">{t('dashboards.explorer.more', { count: fittedBreakdown.hidden })}</p> : null}
          </div>
        ) : (
          <p className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
            {breakdownLoading || !breakdownRows ? <Spinner className="size-5" /> : t('dashboards.explorer.noData')}
          </p>
        )}
      </div>
      <DialogFooter>
        {onInvestigate && from === dashboardRange.from && to === dashboardRange.to ? <Button type="button" variant="outline" onClick={onInvestigate}>{t('dashboards.investigation.action')}</Button> : null}
        {reportHref ? (
          <Button asChild>
            <Link ref={reportRef} href={reportHref}>
              {t('dashboards.widgets.brief.detail.open')}
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </Button>
        ) : null}
      </DialogFooter>
    </div>
  )
}

export default MetricExplorerDialog
