"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useWidgetData, type WidgetDataFetcher } from '@open-mercato/ui/backend/dashboard/widgetData'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { BreakdownList, StackedFlowChart, type StackedFlowChartBucket } from '@open-mercato/ui/backend/charts'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { DateRangeSelect, resolveDateRange, type DateRangePreset } from '@open-mercato/ui/backend/date-range'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { DEFAULT_SETTINGS, hydrateSettings, type SalesByRegionSettings } from './config'
import type { WidgetDataResponse } from '@open-mercato/core/modules/dashboards/services/widgetDataService'
import { createCurrencyFormatters } from '@open-mercato/ui/backend/dashboard/currencyFormatters'
import { UnlabelledAmountNotice } from '@open-mercato/ui/backend/dashboard/UnlabelledAmountNotice'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('dashboards').child({ component: 'sales-by-region' })

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_REGION_SERIES = 5

type TimeBucket = { from: string; to: string; label: string }

function toIsoDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function resolveActiveRange(
  settings: SalesByRegionSettings,
  context: DashboardWidgetComponentProps<SalesByRegionSettings>['context'],
): { from: string; to: string } {
  if (settings.dateRangeMode === 'global' && context.dateRange) {
    return { from: context.dateRange.from, to: context.dateRange.to }
  }
  const range = resolveDateRange(settings.dateRange)
  return { from: toIsoDay(range.start), to: toIsoDay(range.end) }
}

// The widget-data service aggregates one dimension per request, so the time axis
// is built client-side: one batched request per bucket, grouped by region.
function buildTimeBuckets(from: string, to: string, locale?: string): TimeBucket[] {
  const start = new Date(`${from}T00:00:00.000Z`)
  const end = new Date(`${to}T00:00:00.000Z`)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return []
  const spanDays = Math.floor((end.getTime() - start.getTime()) / DAY_MS) + 1
  const buckets: TimeBucket[] = []

  if (spanDays > 62) {
    const crossesYears = start.getUTCFullYear() !== end.getUTCFullYear()
    let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1))
    while (cursor <= end) {
      const monthStart = cursor < start ? start : cursor
      const nextMonth = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1))
      const monthEnd = new Date(nextMonth.getTime() - DAY_MS)
      buckets.push({
        from: toIsoDay(monthStart),
        to: toIsoDay(monthEnd > end ? end : monthEnd),
        label: cursor.toLocaleDateString(locale ?? undefined, {
          month: 'short',
          ...(crossesYears ? { year: '2-digit' } : {}),
          timeZone: 'UTC',
        }),
      })
      cursor = nextMonth
    }
  } else if (spanDays > 14) {
    let cursor = start
    while (cursor <= end) {
      const weekEnd = new Date(cursor.getTime() + 6 * DAY_MS)
      buckets.push({
        from: toIsoDay(cursor),
        to: toIsoDay(weekEnd > end ? end : weekEnd),
        label: cursor.toLocaleDateString(locale ?? undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }),
      })
      cursor = new Date(weekEnd.getTime() + DAY_MS)
    }
  } else {
    let cursor = start
    while (cursor <= end) {
      const day = toIsoDay(cursor)
      buckets.push({
        from: day,
        to: day,
        label: cursor.toLocaleDateString(locale ?? undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }),
      })
      cursor = new Date(cursor.getTime() + DAY_MS)
    }
  }

  return buckets
}

// Every bucket is one widget-data request, so the amount label is only trustworthy when all of
// them resolved the same base currency; a mixed or missing label degrades to "unlabelled".
function resolveUniformCurrency(responses: WidgetDataResponse[]): string | null {
  const codes = new Set(responses.map((response) => response.metadata?.currency ?? null))
  if (codes.size !== 1) return null
  return codes.values().next().value ?? null
}

async function fetchBucketData(
  bucket: TimeBucket,
  settings: SalesByRegionSettings,
  fetchWidgetData: WidgetDataFetcher,
): Promise<WidgetDataResponse> {
  return fetchWidgetData<WidgetDataResponse>({
    entityType: 'sales:orders',
    metric: {
      field: 'grandTotalGrossAmount',
      aggregate: 'sum',
    },
    groupBy: {
      field: 'shippingAddressSnapshot.region',
      limit: Math.max(settings.limit, 20),
    },
    dateRange: { field: 'placedAt', from: bucket.from, to: bucket.to },
  })
}

const SalesByRegionWidget: React.FC<DashboardWidgetComponentProps<SalesByRegionSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  context,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const locale = useLocale()
  const hydrated = React.useMemo(() => hydrateSettings(settings), [settings])
  const [chart, setChart] = React.useState<{ buckets: StackedFlowChartBucket[]; series: string[] }>({ buckets: [], series: [] })
  const [currency, setCurrency] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const money = React.useMemo(() => createCurrencyFormatters(currency, '--', locale), [currency, locale])

  const fetchWidgetData = useWidgetData()
  const showDateRangeControls = hydrated.dateRangeMode === 'custom' || !context.dateRange
  const refresh = React.useCallback(async () => {
    onRefreshStateChange?.(true)
    setLoading(true)
    setError(null)
    try {
      const range = resolveActiveRange(hydrated, context)
      const timeBuckets = buildTimeBuckets(range.from, range.to, locale)
      const responses = await Promise.all(
        timeBuckets.map((bucket) => fetchBucketData(bucket, hydrated, fetchWidgetData)),
      )

      const unknownLabel = t('dashboards.analytics.labels.unknown', 'Unknown')
      const otherLabel = t('dashboards.analytics.labels.other', 'Other')
      const totalsByRegion = new Map<string, number>()
      const perBucket = responses.map((result) => {
        const values = new Map<string, number>()
        for (const item of result.data) {
          const region = String(item.groupKey || unknownLabel)
          const value = Math.max(0, item.value ?? 0)
          values.set(region, (values.get(region) ?? 0) + value)
          totalsByRegion.set(region, (totalsByRegion.get(region) ?? 0) + value)
        }
        return values
      })

      const ranked = [...totalsByRegion.entries()].sort((a, b) => b[1] - a[1])
      const top = ranked.slice(0, MAX_REGION_SERIES).map(([region]) => region)
      const hasOther = ranked.length > top.length
      const series = hasOther ? [...top, otherLabel] : top

      const buckets: StackedFlowChartBucket[] = timeBuckets.map((bucket, index) => {
        const source = perBucket[index] ?? new Map<string, number>()
        const values: Record<string, number> = {}
        let other = 0
        for (const [region, value] of source) {
          if (top.includes(region)) values[region] = value
          else other += value
        }
        if (hasOther && other > 0) values[otherLabel] = other
        return { label: bucket.label, values }
      })

      const bucketTotal = (bucket: StackedFlowChartBucket) =>
        Object.values(bucket.values).reduce((sum, value) => sum + value, 0)
      let firstFilled = buckets.findIndex((bucket) => bucketTotal(bucket) > 0)
      if (firstFilled === -1) firstFilled = 0
      let lastFilled = buckets.length - 1
      while (lastFilled > firstFilled && bucketTotal(buckets[lastFilled]) === 0) lastFilled -= 1

      setChart({ buckets: buckets.slice(firstFilled, lastFilled + 1), series })
      setCurrency(resolveUniformCurrency(responses))
    } catch (err) {
      logger.error('Failed to load sales by region data', { err })
      setError(t('dashboards.analytics.widgets.salesByRegion.error', 'Failed to load data'))
    } finally {
      setLoading(false)
      onRefreshStateChange?.(false)
    }
  }, [context, hydrated, fetchWidgetData, locale, onRefreshStateChange, t])

  React.useEffect(() => {
    refresh().catch(() => {})
  }, [refresh, refreshToken])

  if (mode === 'settings') {
    return (
      <div className="space-y-4 text-sm">
        <div className="space-y-1.5">
          <label htmlFor="sales-by-region-date-range-mode" className="text-xs font-semibold uppercase text-muted-foreground">
            {t('dashboards.widgets.dateRange.mode.label', 'Date range source')}
          </label>
          <Select
            value={hydrated.dateRangeMode}
            onValueChange={(dateRangeMode) => onSettingsChange({ ...hydrated, dateRangeMode: dateRangeMode as 'global' | 'custom' })}
          >
            <SelectTrigger id="sales-by-region-date-range-mode" size="sm">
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
            id="sales-by-region-date-range"
            label={t('dashboards.analytics.settings.dateRange', 'Date Range')}
            value={hydrated.dateRange}
            onChange={(dateRange: DateRangePreset) => onSettingsChange({ ...hydrated, dateRange })}
          />
        )}
        <div className="space-y-1.5">
          <label htmlFor="sales-by-region-variant" className="text-xs font-semibold uppercase text-muted-foreground">
            {t('dashboards.analytics.settings.chartVariant', 'Chart Style')}
          </label>
          <Select value={hydrated.variant} onValueChange={(variant) => onSettingsChange({ ...hydrated, variant: variant as SalesByRegionSettings['variant'] })}>
            <SelectTrigger id="sales-by-region-variant" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="bars">{t('dashboards.analytics.chartVariant.bars', 'Bars')}</SelectItem>
              <SelectItem value="flow">{t('dashboards.analytics.chartVariant.flow', 'Flow over time')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <label
            htmlFor="sales-by-region-limit"
            className="text-xs font-semibold uppercase text-muted-foreground"
          >
            {t('dashboards.analytics.settings.limit', 'Number of items')}
          </label>
          <Input
            id="sales-by-region-limit"
            type="number"
            min={1}
            max={20}
            className="w-24"
            value={hydrated.limit}
            onChange={(e) => {
              const next = Number(e.target.value)
              onSettingsChange({ ...hydrated, limit: Number.isFinite(next) ? next : hydrated.limit })
            }}
          />
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Spinner className="h-6 w-6 text-muted-foreground" />
      </div>
    )
  }

  if (error) {
    return <p className="text-sm text-destructive">{error}</p>
  }

  const otherLabel = t('dashboards.analytics.labels.other', 'Other')
  const regionTotals = chart.series
    .map((region) => ({ label: region, value: chart.buckets.reduce((sum, bucket) => sum + (bucket.values[region] ?? 0), 0) }))
    .filter((row) => row.value > 0)

  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 min-h-0">
        {hydrated.variant === 'bars' && regionTotals.length > 0 ? (
          <BreakdownList rows={regionTotals} formatValue={money.formatCompact} locale={locale} />
        ) : (
          <StackedFlowChart
            data={chart.buckets}
            series={chart.series}
            colors={{ [otherLabel]: 'var(--muted-foreground)' }}
            valueFormatter={money.formatCompact}
            emptyMessage={t('dashboards.analytics.widgets.salesByRegion.empty', 'No regional sales data for this period')}
          />
        )}
      </div>
      <UnlabelledAmountNotice currency={currency} loading={loading} error={error} />
    </div>
  )
}

export default SalesByRegionWidget
