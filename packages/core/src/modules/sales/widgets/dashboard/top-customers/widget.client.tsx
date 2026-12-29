"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useWidgetData, type WidgetDataFetcher } from '@open-mercato/ui/backend/dashboard/widgetData'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { TopNTable, type TopNTableColumn } from '@open-mercato/ui/backend/charts'
import { DateRangeSelect, type DateRangePreset } from '@open-mercato/ui/backend/date-range'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { DEFAULT_SETTINGS, hydrateSettings, type TopCustomersSettings } from './config'
import type { WidgetDataResponse } from '@open-mercato/core/modules/dashboards/services/widgetDataService'
import { createCurrencyFormatters } from '@open-mercato/ui/backend/dashboard/currencyFormatters'
import { UnlabelledAmountNotice } from '@open-mercato/ui/backend/dashboard/UnlabelledAmountNotice'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('dashboards').child({ component: 'top-customers' })

type CustomerRow = {
  rank: number
  customerId: string
  revenue: number
}

async function fetchTopCustomersData(
  settings: TopCustomersSettings,
  context: DashboardWidgetComponentProps<TopCustomersSettings>['context'],
  fetchWidgetData: WidgetDataFetcher,
): Promise<WidgetDataResponse> {
  const body = {
    entityType: 'sales:orders',
    metric: {
      field: 'grandTotalGrossAmount',
      aggregate: 'sum',
    },
    groupBy: {
      field: 'customerEntityId',
      limit: settings.limit,
      resolveLabels: true,
    },
    dateRange: settings.dateRangeMode === 'global' && context.dateRange
      ? { field: 'placedAt', from: context.dateRange.from, to: context.dateRange.to }
      : { field: 'placedAt', preset: settings.dateRange },
  }

  return fetchWidgetData<WidgetDataResponse>(body)
}

function formatCustomerName(name: string | null, unknownLabel: string): string {
  if (!name) return unknownLabel
  return name
}

const TopCustomersWidget: React.FC<DashboardWidgetComponentProps<TopCustomersSettings>> = ({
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
  const [data, setData] = React.useState<CustomerRow[]>([])
  const [currency, setCurrency] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const money = React.useMemo(() => createCurrencyFormatters(currency, '--', locale), [currency, locale])

  const unknownLabel = t('dashboards.analytics.labels.unknown', 'Unknown')
  const columns: TopNTableColumn<CustomerRow>[] = React.useMemo(
    () => [
      {
        key: 'rank',
        header: '#',
        width: '40px',
      },
      {
        key: 'customerId',
        header: t('dashboards.analytics.widgets.topCustomers.column.customer', 'Customer'),
        formatter: (value) => formatCustomerName(String(value || ''), unknownLabel),
      },
      {
        key: 'revenue',
        header: t('dashboards.analytics.widgets.topCustomers.column.revenue', 'Revenue'),
        align: 'right',
        formatter: (value: unknown) => money.formatSafe(value),
      },
    ],
    [t, unknownLabel, money],
  )

  const fetchWidgetData = useWidgetData()
  const showDateRangeControls = hydrated.dateRangeMode === 'custom' || !context.dateRange
  const refresh = React.useCallback(async () => {
    onRefreshStateChange?.(true)
    setLoading(true)
    setError(null)
    try {
      const result = await fetchTopCustomersData(hydrated, context, fetchWidgetData)
      const tableData: CustomerRow[] = result.data.map((item, index) => ({
        rank: index + 1,
        customerId: item.groupLabel || String(item.groupKey || t('dashboards.analytics.labels.unknown', 'Unknown')),
        revenue: item.value ?? 0,
      }))
      setData(tableData)
      setCurrency(result.metadata?.currency ?? null)
    } catch (err) {
      logger.error('Failed to load top customers data', { err })
      setError(t('dashboards.analytics.widgets.topCustomers.error', 'Failed to load data'))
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
          <label htmlFor="top-customers-date-range-mode" className="text-xs font-semibold uppercase text-muted-foreground">
            {t('dashboards.widgets.dateRange.mode.label', 'Date range source')}
          </label>
          <Select
            value={hydrated.dateRangeMode}
            onValueChange={(dateRangeMode) => onSettingsChange({ ...hydrated, dateRangeMode: dateRangeMode as 'global' | 'custom' })}
          >
            <SelectTrigger id="top-customers-date-range-mode" size="sm">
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
            id="top-customers-date-range"
            label={t('dashboards.analytics.settings.dateRange', 'Date Range')}
            value={hydrated.dateRange}
            onChange={(dateRange: DateRangePreset) => onSettingsChange({ ...hydrated, dateRange })}
          />
        )}
        <div className="space-y-1.5">
          <label
            htmlFor="top-customers-limit"
            className="text-xs font-semibold uppercase text-muted-foreground"
          >
            {t('dashboards.analytics.settings.limit', 'Number of items')}
          </label>
          <Input
            id="top-customers-limit"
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

  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 min-h-0">
        <TopNTable
          bare
          data={data}
          columns={columns}
          loading={loading}
          error={error}
          emptyMessage={t('dashboards.analytics.widgets.topCustomers.empty', 'No customer data for this period')}
        />
      </div>
      <UnlabelledAmountNotice currency={currency} loading={loading} error={error} />
    </div>
  )
}

export default TopCustomersWidget
