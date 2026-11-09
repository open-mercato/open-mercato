"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatGroupValueLabel } from '../../../lib/groupValueLabel'
import { useWidgetData } from '@open-mercato/ui/backend/dashboard/widgetData'
import { BarChart, KpiCard, LineChart, PieChart, TileHeader, TopNTable, type TopNTableColumn } from '@open-mercato/ui/backend/charts'
import { MetricIcon } from '../../../lib/metricIcon'
import { formatCurrency, formatCurrencyWithDecimals } from '../../../lib/formatters'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { DEFAULT_SETTINGS, hydrateSettings, type CustomMetricSettings } from './config'
import { buildRequest, findField, normalizeSettings, useCustomMetricCatalog } from './lib'
import type { DateGranularity } from '../../../lib/aggregations'
import type { WidgetDataResponse } from '../../../services/widgetDataService'
import { resolveKpiDelta } from '../../../lib/kpiRequests'

type ChartRow = Record<string, string | number | null | undefined>
type TableRow = Record<string, unknown> & { rank: number; label: string; value: number }

const VALUE_KEY = 'value'

function createNumberFormatter(locale?: string): (value: number) => string {
  const formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 })
  return (value) => formatter.format(value)
}

function formatGroupLabel(value: unknown, fallback: string): string {
  if (value === null || value === undefined || value === '') return fallback
  return String(value)
}

function formatDateGroup(value: unknown, granularity: DateGranularity | null, locale?: string): string {
  const raw = formatGroupLabel(value, '')
  if (!raw) return ''
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return raw
  switch (granularity) {
    case 'month':
      return date.toLocaleDateString(locale, { month: 'short', year: 'numeric' })
    case 'quarter':
      return `Q${Math.floor(date.getMonth() / 3) + 1} ${date.getFullYear()}`
    case 'year':
      return date.toLocaleDateString(locale, { year: 'numeric' })
    default:
      return date.toLocaleDateString(locale, { month: 'short', day: 'numeric' })
  }
}

const CustomMetricWidgetClient: React.FC<DashboardWidgetComponentProps<CustomMetricSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  context,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const locale = useLocale()
  const hydrated = React.useMemo(() => hydrateSettings(settings), [settings])
  const { catalog, loading: catalogLoading, error: catalogError } = useCustomMetricCatalog()
  const [data, setData] = React.useState<WidgetDataResponse | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const fetchWidgetData = useWidgetData()
  const normalized = React.useMemo(() => normalizeSettings(hydrated, catalog), [catalog, hydrated])
  const entity = React.useMemo(
    () => catalog.find((item) => item.entityType === normalized.entityType) ?? null,
    [catalog, normalized.entityType],
  )
  const selectedMetric = findField(entity, normalized.metricField)
  const selectedGroup = findField(entity, normalized.groupByField)
  const request = React.useMemo(() => buildRequest(normalized, entity, context), [context, entity, normalized])
  const displayTitle = normalized.title.trim() || t('dashboards.widgets.customMetric.title')
  const loadError = t('dashboards.widgets.customMetric.errors.loadCatalog')

  const refresh = React.useCallback(async () => {
    if (!request || mode !== 'view') return
    onRefreshStateChange?.(true)
    setLoading(true)
    setError(null)
    try {
      setData(await fetchWidgetData<WidgetDataResponse>(request))
    } catch {
      setError(loadError)
    } finally {
      setLoading(false)
      onRefreshStateChange?.(false)
    }
  }, [fetchWidgetData, loadError, mode, onRefreshStateChange, request])

  React.useEffect(() => {
    if (mode === 'view') refresh().catch(() => {})
  }, [mode, refresh, refreshToken])

  if (catalogLoading) return <KpiCard appearance="minimal" value={null} loading />
  if (catalogError) return <KpiCard appearance="minimal" value={null} error={loadError} />
  if (!request) {
    return <EmptyState size="sm" title={t('dashboards.widgets.customMetric.title')} description={t('dashboards.widgets.customMetric.description')} />
  }

  const currency = normalized.aggregate !== 'count' ? data?.metadata?.currency ?? null : null
  const formatNumber = currency
    ? (value: number) => (normalized.aggregate === 'avg' ? formatCurrencyWithDecimals(value, { currency, locale }) : formatCurrency(value, { currency, locale }))
    : createNumberFormatter(locale)
  const unknownLabel = t('dashboards.analytics.labels.unknown')
  const groupLabel = selectedGroup?.label ?? t('dashboards.widgets.customMetric.settings.groupBy')
  const valueLabel = selectedMetric?.label ?? t('dashboards.analytics.labels.value')
  const groupedRows = data?.data ?? []
  const chartRows: ChartRow[] = groupedRows.map((item) => ({
    group: selectedGroup?.kind === 'timestamp' ? formatDateGroup(item.groupKey, normalized.granularity, locale) : formatGroupValueLabel(item.groupLabel ?? item.groupKey, t, unknownLabel),
    [VALUE_KEY]: item.value ?? 0,
  }))
  const tableRows: TableRow[] = groupedRows.map((item, index) => ({
    rank: index + 1,
    label: formatGroupValueLabel(item.groupLabel ?? item.groupKey, t, unknownLabel),
    value: item.value ?? 0,
  }))
  const tableColumns: TopNTableColumn<TableRow>[] = [
    { key: 'rank', header: '#', width: '40px' },
    { key: 'label', header: groupLabel },
    { key: 'value', header: valueLabel, align: 'right', formatter: (value) => typeof value === 'number' ? formatNumber(value) : String(value ?? '') },
  ]
  const comparisonLabel = context.dateRange?.compare === 'previous_year'
    ? t('dashboards.analytics.comparison.vsLastYear')
    : t('dashboards.analytics.comparison.vsPreviousPeriod')
  const delta = resolveKpiDelta(data?.comparison)

  const icon = <MetricIcon entityType={normalized.entityType} metricField={normalized.metricField} aggregate={normalized.aggregate} />
  if (normalized.visualization === 'kpi') {
    return <KpiCard appearance="minimal" title={displayTitle} icon={icon} value={data?.value ?? null} loading={loading} error={error} delta={delta} comparisonLabel={delta ? comparisonLabel : undefined} formatValue={formatNumber} />
  }
  const emptyMessage = t('dashboards.widgets.customMetric.description')
  const body = normalized.visualization === 'line'
    ? <LineChart bare data={chartRows} index="group" categories={[VALUE_KEY]} categoryLabels={{ [VALUE_KEY]: valueLabel }} loading={loading} error={error} colors={['indigo']} valueFormatter={formatNumber} emptyMessage={emptyMessage} />
    : normalized.visualization === 'bar'
      ? <BarChart data={chartRows} index="group" categories={[VALUE_KEY]} highlight="last" categoryLabels={{ [VALUE_KEY]: valueLabel }} loading={loading} error={error} colors={['indigo']} valueFormatter={formatNumber} emptyMessage={emptyMessage} />
      : normalized.visualization === 'donut'
        ? <PieChart data={tableRows.map((row) => ({ name: row.label, value: row.value }))} loading={loading} error={error} variant="donut" colors={['indigo', 'teal', 'orange', 'cyan', 'rose']} valueFormatter={formatNumber} emptyMessage={emptyMessage} />
        : <TopNTable bare data={tableRows} columns={tableColumns} loading={loading} error={error} emptyMessage={emptyMessage} />
  return (
    <div className="flex h-full min-w-0 flex-col gap-4">
      <TileHeader title={displayTitle} icon={icon} />
      <div className="min-h-0 flex-1">{body}</div>
    </div>
  )
}

export default CustomMetricWidgetClient
