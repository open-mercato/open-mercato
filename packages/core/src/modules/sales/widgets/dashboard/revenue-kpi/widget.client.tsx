"use client"

import * as React from 'react'
import { useWeekStartsOn } from '@open-mercato/ui/primitives/date-locale-settings'
import { Banknote } from 'lucide-react'
import type { DashboardDateRangeCompare, DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useWidgetData, type WidgetDataFetcher } from '@open-mercato/ui/backend/dashboard/widgetData'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { KpiCard, type KpiTrend } from '@open-mercato/ui/backend/charts'
import {
  DateRangeSelect,
  InlineDateRangeSelect,
  type DateRangePreset,
  getComparisonLabelKey,
} from '@open-mercato/ui/backend/date-range'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'
import { DEFAULT_SETTINGS, hydrateSettings, type RevenueKpiSettings } from './config'
import type { WidgetDataRequest, WidgetDataResponse } from '@open-mercato/core/modules/dashboards/services/widgetDataService'
import { formatShortDate } from '@open-mercato/core/modules/dashboards/lib/formatters'
import { createCurrencyFormatters } from '@open-mercato/ui/backend/dashboard/currencyFormatters'
import { UnlabelledAmountNotice } from '@open-mercato/ui/backend/dashboard/UnlabelledAmountNotice'
import { buildKpiWidgetRequests, mapKpiSeriesToTrend, resolveKpiDelta } from '@open-mercato/core/modules/dashboards/lib/kpiRequests'
import { resolveKpiSignal, type KpiSignalMode } from '@open-mercato/core/modules/dashboards/lib/kpiSignal'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ArrowUpRight } from 'lucide-react'
import { KpiExplorerTrigger } from '@open-mercato/core/modules/dashboards/widgets/dashboard/brief/KpiExplorerTrigger'
import { ORDERS_RECORDS_LINK } from '@open-mercato/core/modules/sales/lib/analyticsRecords'

const logger = createLogger('dashboards').child({ component: 'revenue-kpi' })

type SeriesSource = { response: WidgetDataResponse; request: WidgetDataRequest }

function getWidgetCompare(settings: RevenueKpiSettings): DashboardDateRangeCompare {
  return settings.showComparison ? 'previous_period' : 'none'
}

function getComparisonLabel(
  compare: DashboardDateRangeCompare,
  settings: RevenueKpiSettings,
  usesDashboardDateRange: boolean,
  t: (key: string, fallback: string) => string,
): string | undefined {
  if (compare === 'none') return undefined
  if (usesDashboardDateRange) {
    if (compare === 'previous_year') {
      return t('dashboards.analytics.comparison.vsLastYear', 'vs last year')
    }
    return t('dashboards.analytics.comparison.vsPreviousPeriod', 'vs previous period')
  }
  const comparisonLabelInfo = getComparisonLabelKey(settings.dateRange)
  return t(comparisonLabelInfo.key, comparisonLabelInfo.fallback)
}

async function fetchRevenueData(
  settings: RevenueKpiSettings,
  context: DashboardWidgetComponentProps<RevenueKpiSettings>['context'],
  fetchWidgetData: WidgetDataFetcher,
): Promise<{ data: WidgetDataResponse; series?: SeriesSource; compare: DashboardDateRangeCompare; usesDashboardDateRange: boolean }> {
  const requests = buildKpiWidgetRequests('revenue', {
    dateRangeMode: settings.dateRangeMode,
    dateRange: settings.dateRange,
    compare: getWidgetCompare(settings),
    dashboardDateRange: context.dateRange,
  })
  const seriesPromise = fetchWidgetData<WidgetDataResponse>(requests.seriesRequest)
    .then((response): SeriesSource => ({ response, request: requests.seriesRequest }))
    .catch((err) => {
      logger.error('Failed to load revenue KPI sparkline data', { err })
      return undefined
    })
  const [data, series] = await Promise.all([
    fetchWidgetData<WidgetDataResponse>(requests.valueRequest),
    seriesPromise,
  ])
  return { data, series, compare: requests.compare, usesDashboardDateRange: requests.usesDashboardDateRange }
}

const RevenueKpiWidget: React.FC<DashboardWidgetComponentProps<RevenueKpiSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  context,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const locale = useLocale()
  const weekStartsOn = useWeekStartsOn()
  const hydrated = React.useMemo(() => hydrateSettings(settings), [settings])
  const [value, setValue] = React.useState<number | null>(null)
  const [delta, setDelta] = React.useState<KpiTrend | undefined>(undefined)
  const [series, setSeries] = React.useState<SeriesSource | undefined>(undefined)
  const [comparisonLabel, setComparisonLabel] = React.useState<string | undefined>(undefined)
  const [currency, setCurrency] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const money = React.useMemo(() => createCurrencyFormatters(currency, '--', locale), [currency, locale])
  const resolvedSignal = React.useMemo(
    () => hydrated.signalMode === 'xmr' && series
      ? resolveKpiSignal(series.response, series.request, { weekStartsOn, fillMissing: true, t, formatValue: money.format })
      : undefined,
    [hydrated.signalMode, series, t, money.format, weekStartsOn],
  )
  const sparkline = resolvedSignal?.values ?? (series ? mapKpiSeriesToTrend(series.response) : undefined)

  const fetchWidgetData = useWidgetData()
  const showDateRangeControls = hydrated.dateRangeMode === 'custom' || !context.dateRange
  const refresh = React.useCallback(async () => {
    onRefreshStateChange?.(true)
    setLoading(true)
    setError(null)
    try {
      const { data, series: nextSeries, compare, usesDashboardDateRange } = await fetchRevenueData(hydrated, context, fetchWidgetData)
      setValue(data.value)
      setCurrency(data.metadata?.currency ?? null)
      setSeries(nextSeries)
      const resolvedDelta = resolveKpiDelta(data.comparison)
      setDelta(resolvedDelta)
      setComparisonLabel(
        resolvedDelta
          ? getComparisonLabel(compare, hydrated, usesDashboardDateRange, t)
          : compare === 'none'
            ? undefined
            : t('dashboards.analytics.comparison.noComparison', 'No comparison'),
      )
    } catch (err) {
      logger.error('Failed to load revenue KPI data', { err })
      setError(t('dashboards.analytics.widgets.revenueKpi.error', 'Failed to load data'))
    } finally {
      setLoading(false)
      onRefreshStateChange?.(false)
    }
  }, [context, hydrated, fetchWidgetData, onRefreshStateChange, t])

  React.useEffect(() => {
    refresh().catch(() => {})
  }, [refresh, refreshToken])

  if (mode === 'settings') {
    return (
      <div className="space-y-4 text-sm">
        <div className="space-y-1.5">
          <label htmlFor="revenue-kpi-date-range-mode" className="text-xs font-semibold uppercase text-muted-foreground">
            {t('dashboards.widgets.dateRange.mode.label', 'Date range source')}
          </label>
          <Select
            value={hydrated.dateRangeMode}
            onValueChange={(dateRangeMode) => onSettingsChange({ ...hydrated, dateRangeMode: dateRangeMode as 'global' | 'custom' })}
          >
            <SelectTrigger id="revenue-kpi-date-range-mode" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="global">{t('dashboards.widgets.dateRange.mode.global', 'Dashboard range')}</SelectItem>
              <SelectItem value="custom">{t('dashboards.widgets.dateRange.mode.custom', 'Custom range')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {showDateRangeControls && (
          <DateRangeSelect
            id="revenue-kpi-date-range"
            label={t('dashboards.analytics.settings.dateRange', 'Date Range')}
            value={hydrated.dateRange}
            onChange={(dateRange: DateRangePreset) => onSettingsChange({ ...hydrated, dateRange })}
          />
        )}
        <CheckboxField
          id="revenue-kpi-show-comparison"
          checked={hydrated.showComparison}
          onCheckedChange={(checked) => onSettingsChange({ ...hydrated, showComparison: checked === true })}
          label={t('dashboards.analytics.settings.showComparison', 'Show comparison')}
        />
        <div className="space-y-1.5">
          <label htmlFor="revenue-kpi-signal-mode" className="text-xs font-semibold uppercase text-muted-foreground">
            {t('dashboards.analytics.settings.signalMode', 'Change indicator')}
          </label>
          <Select
            value={hydrated.signalMode}
            onValueChange={(signalMode) => onSettingsChange({ ...hydrated, signalMode: signalMode as KpiSignalMode })}
          >
            <SelectTrigger id="revenue-kpi-signal-mode" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="xmr">{t('dashboards.analytics.settings.signalMode.xmr', 'Signal or noise (typical range)')}</SelectItem>
              <SelectItem value="delta">{t('dashboards.analytics.settings.signalMode.delta', 'Percent change vs previous period')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
    )
  }

  return (
    <KpiExplorerTrigger records={ORDERS_RECORDS_LINK} metricKey="revenue" title={t('dashboards.analytics.widgets.revenueKpi.title', 'Revenue')} context={context} dateRangeMode={hydrated.dateRangeMode ?? 'global'} preset={hydrated.dateRange} disabled={loading || !!error}>
      <KpiCard appearance="minimal"
        axisLabels={!showDateRangeControls && context.dateRange ? { start: formatShortDate(context.dateRange.from, locale), end: formatShortDate(context.dateRange.to, locale) } : undefined}
        title={t('dashboards.analytics.widgets.revenueKpi.title', 'Revenue')}
        icon={<Banknote className="size-5" />}
        accent="var(--chart-1)"
        value={value}
        trend={sparkline}
        signal={resolvedSignal?.signal}
        delta={delta}
        comparisonLabel={comparisonLabel}
        loading={loading}
        error={error}
        formatValue={money.format}
        footer={<UnlabelledAmountNotice currency={currency} loading={loading} error={error} />}
        headerAction={showDateRangeControls ? (
          <span className="relative z-10">
          <InlineDateRangeSelect
            value={hydrated.dateRange}
            onChange={(dateRange) => onSettingsChange({ ...hydrated, dateRange })}
          />
          </span>
        ) : context.editing ? null : <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
      />
    </KpiExplorerTrigger>
  )
}

export default RevenueKpiWidget
