"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useWidgetData, type WidgetDataFetcher } from '@open-mercato/ui/backend/dashboard/widgetData'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { BreakdownList, PieChart, type PieChartDataItem } from '@open-mercato/ui/backend/charts'
import {
  DateRangeSelect,
  InlineDateRangeSelect,
  type DateRangePreset,
} from '@open-mercato/ui/backend/date-range'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { DEFAULT_SETTINGS, hydrateSettings, type OrdersByStatusSettings } from './config'
import type { WidgetDataResponse } from '@open-mercato/core/modules/dashboards/services/widgetDataService'
import { formatGroupValueLabel } from '@open-mercato/core/modules/dashboards/lib/groupValueLabel'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('dashboards').child({ component: 'orders-by-status' })

async function fetchOrdersByStatusData(
  settings: OrdersByStatusSettings,
  context: DashboardWidgetComponentProps<OrdersByStatusSettings>['context'],
  fetchWidgetData: WidgetDataFetcher,
): Promise<WidgetDataResponse> {
  const body = {
    entityType: 'sales:orders',
    metric: {
      field: 'id',
      aggregate: 'count',
    },
    groupBy: {
      field: 'status',
    },
    dateRange: settings.dateRangeMode === 'global' && context.dateRange
      ? { field: 'placedAt', from: context.dateRange.from, to: context.dateRange.to }
      : { field: 'placedAt', preset: settings.dateRange },
  }

  return fetchWidgetData<WidgetDataResponse>(body)
}

const ORDER_STATUS_KEYS: Record<string, string> = {
  draft: 'dashboards.analytics.orderStatus.draft',
  pending: 'dashboards.analytics.orderStatus.pending',
  confirmed: 'dashboards.analytics.orderStatus.confirmed',
  processing: 'dashboards.analytics.orderStatus.processing',
  shipped: 'dashboards.analytics.orderStatus.shipped',
  delivered: 'dashboards.analytics.orderStatus.delivered',
  cancelled: 'dashboards.analytics.orderStatus.cancelled',
}

function formatStatusLabel(status: string | null, t: (key: string, fallback: string) => string): string {
  if (!status) return t('dashboards.analytics.labels.unknown', 'Unknown')
  const key = ORDER_STATUS_KEYS[status.toLowerCase()]
  if (key) {
    return t(key, status.replace(/_/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase()))
  }
  return formatGroupValueLabel(status, t, t('dashboards.analytics.labels.unknown', 'Unknown'))
}

const OrdersByStatusWidget: React.FC<DashboardWidgetComponentProps<OrdersByStatusSettings>> = ({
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
  const [data, setData] = React.useState<PieChartDataItem[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  const fetchWidgetData = useWidgetData()
  const showDateRangeControls = hydrated.dateRangeMode === 'custom' || !context.dateRange
  const refresh = React.useCallback(async () => {
    onRefreshStateChange?.(true)
    setLoading(true)
    setError(null)
    try {
      const result = await fetchOrdersByStatusData(hydrated, context, fetchWidgetData)
      const chartData = result.data.map((item) => ({
        name: formatStatusLabel(item.groupKey as string | null, t),
        value: item.value ?? 0,
      }))
      setData(chartData)
    } catch (err) {
      logger.error('Failed to load orders by status data', { err })
      setError(t('dashboards.analytics.widgets.ordersByStatus.error', 'Failed to load data'))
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
          <label htmlFor="orders-by-status-date-range-mode" className="text-xs font-semibold uppercase text-muted-foreground">
            {t('dashboards.widgets.dateRange.mode.label', 'Date range source')}
          </label>
          <Select
            value={hydrated.dateRangeMode}
            onValueChange={(dateRangeMode) => onSettingsChange({ ...hydrated, dateRangeMode: dateRangeMode as 'global' | 'custom' })}
          >
            <SelectTrigger id="orders-by-status-date-range-mode" size="sm">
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
            id="orders-by-status-date-range"
            label={t('dashboards.analytics.settings.dateRange', 'Date Range')}
            value={hydrated.dateRange}
            onChange={(dateRange: DateRangePreset) => onSettingsChange({ ...hydrated, dateRange })}
          />
        )}
        <div className="space-y-1.5">
          <label
            htmlFor="orders-by-status-variant"
            className="text-xs font-semibold uppercase text-muted-foreground"
          >
            {t('dashboards.analytics.settings.chartVariant', 'Chart Style')}
          </label>
          <Select
            value={hydrated.variant}
            onValueChange={(value) => onSettingsChange({ ...hydrated, variant: value as OrdersByStatusSettings['variant'] })}
          >
            <SelectTrigger id="orders-by-status-variant" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="bars">{t('dashboards.analytics.chartVariant.bars', 'Bars')}</SelectItem>
              <SelectItem value="donut">{t('dashboards.analytics.chartVariant.donut', 'Donut')}</SelectItem>
              <SelectItem value="pie">{t('dashboards.analytics.chartVariant.pie', 'Pie')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full">
      {showDateRangeControls && (
        <div className="flex justify-end mb-2">
          <InlineDateRangeSelect
            value={hydrated.dateRange}
            onChange={(dateRange) => onSettingsChange({ ...hydrated, dateRange })}
          />
        </div>
      )}
      <div className="flex-1 min-h-0">
        {hydrated.variant === 'bars' && !loading && !error && data.length > 0 ? (
          <BreakdownList rows={data.map((item) => ({ label: item.name, value: item.value }))} locale={locale} />
        ) : (
          <PieChart
            data={data}
            loading={loading}
            error={error}
            variant={hydrated.variant === 'pie' ? 'pie' : 'donut'}
            colors={['indigo', 'teal', 'orange', 'cyan', 'rose', 'violet']}
            emptyMessage={t('dashboards.analytics.widgets.ordersByStatus.empty', 'No orders for this period')}
          />
        )}
      </div>
    </div>
  )
}

export default OrdersByStatusWidget
