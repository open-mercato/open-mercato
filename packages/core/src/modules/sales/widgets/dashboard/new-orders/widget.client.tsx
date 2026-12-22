"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { WidgetListRow, WidgetPageSizeField, WidgetSeeAllLink, formatGroupValueLabel, formatWidgetRowTimestamp } from '@open-mercato/ui/backend/dashboard'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { DEFAULT_SETTINGS, hydrateSalesNewOrdersSettings, type DatePeriodOption, type SalesNewOrdersSettings } from './config'
import { readString, toDateInputValue, openNativeDatePicker, formatAmount } from '../shared'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { SALES_RECURRENCE_FREQUENCIES, type SalesRecurrenceFrequency } from '../../../lib/recurrence'
import { formatRecurringTotalLabel } from '../../../lib/recurrenceLabel'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { EmptyStateIllustration } from '@open-mercato/ui/primitives/empty-state-illustration'

const logger = createLogger('sales')

type NewOrderItem = {
  id: string
  orderNumber: string
  status: string | null
  customerName: string | null
  customerEntityId: string | null
  netAmount: string
  grossAmount: string
  currency: string | null
  createdAt: string
  recurrenceFrequency: SalesRecurrenceFrequency | null
}

function readRecurrenceFrequency(value: unknown): SalesRecurrenceFrequency | null {
  return typeof value === 'string' && (SALES_RECURRENCE_FREQUENCIES as readonly string[]).includes(value)
    ? (value as SalesRecurrenceFrequency)
    : null
}

type NewOrdersApiPayload = {
  items?: unknown[]
  error?: string
}

function parseNewOrderItems(payload: NewOrdersApiPayload | null): NewOrderItem[] {
  const rawItems = Array.isArray(payload?.items) ? payload?.items : []
  return rawItems
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const data = item as Record<string, unknown>
      const id = readString(data.id)
      const orderNumber = readString(data.orderNumber)
      const createdAt = readString(data.createdAt)
      if (!id || !orderNumber || !createdAt) return null
      return {
        id,
        orderNumber,
        status: readString(data.status),
        customerName: readString(data.customerName),
        customerEntityId: readString(data.customerEntityId),
        netAmount: readString(data.netAmount) ?? '0',
        grossAmount: readString(data.grossAmount) ?? '0',
        currency: readString(data.currency),
        createdAt,
        recurrenceFrequency: readRecurrenceFrequency(data.recurrenceFrequency),
      }
    })
    .filter((item): item is NewOrderItem => !!item)
}

type DashboardRange = { from: string; to: string } | null

async function loadNewOrders(settings: SalesNewOrdersSettings, dashboardRange: DashboardRange): Promise<NewOrderItem[]> {
  // The route knows its own periods; the dashboard range travels as a custom range covering whole days.
  const followsDashboard = settings.datePeriod === 'dashboard'
  const params = new URLSearchParams({
    limit: String(settings.pageSize),
    datePeriod: followsDashboard ? (dashboardRange ? 'custom' : 'last30d') : settings.datePeriod,
  })
  if (followsDashboard && dashboardRange) {
    params.set('customFrom', new Date(`${dashboardRange.from}T00:00:00`).toISOString())
    params.set('customTo', new Date(`${dashboardRange.to}T23:59:59.999`).toISOString())
  } else if (settings.datePeriod === 'custom') {
    if (settings.customFrom) params.set('customFrom', settings.customFrom)
    if (settings.customTo) params.set('customTo', settings.customTo)
  }

  const call = await apiCall<NewOrdersApiPayload>(`/api/sales/dashboard/widgets/new-orders?${params.toString()}`)
  if (!call.ok) {
    const message =
      typeof (call.result as Record<string, unknown> | null)?.error === 'string'
        ? ((call.result as Record<string, unknown>).error as string)
        : `Request failed with status ${call.status}`
    throw new Error(message)
  }
  return parseNewOrderItems(call.result ?? null)
}

function resolveDetailHref(item: NewOrderItem): string | null {
  return item.id ? `/backend/sales/orders/${encodeURIComponent(item.id)}` : null
}


const SalesNewOrdersWidget: React.FC<DashboardWidgetComponentProps<SalesNewOrdersSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
  context,
}) => {
  const translate = useT()
  const hydrated = React.useMemo(() => hydrateSalesNewOrdersSettings(settings), [settings])
  const rangeFrom = context?.dateRange?.from ?? null
  const rangeTo = context?.dateRange?.to ?? null
  const dashboardRange = React.useMemo<DashboardRange>(() => (rangeFrom && rangeTo ? { from: rangeFrom, to: rangeTo } : null), [rangeFrom, rangeTo])
  const [items, setItems] = React.useState<NewOrderItem[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [locale, setLocale] = React.useState<string | undefined>(undefined)

  React.useEffect(() => {
    if (typeof navigator !== 'undefined') {
      setLocale(navigator.language)
    }
  }, [])

  const refresh = React.useCallback(async () => {
    onRefreshStateChange?.(true)
    setLoading(true)
    setError(null)
    try {
      const data = await loadNewOrders(hydrated, dashboardRange)
      setItems(data)
    } catch (err) {
      logger.error('Failed to load new orders widget data', { err })
      setError(translate('sales.widgets.newOrders.error', 'Failed to load orders'))
    } finally {
      setLoading(false)
      onRefreshStateChange?.(false)
    }
  }, [dashboardRange, hydrated, onRefreshStateChange, translate])

  React.useEffect(() => {
    refresh().catch(() => {})
  }, [refresh, refreshToken])

  if (mode === 'settings') {
    return (
      <div className="space-y-4 text-sm">
        <WidgetPageSizeField
          label={translate('sales.widgets.newOrders.settings.pageSize', 'Number of Orders')}
          value={hydrated.pageSize}
          onChange={(pageSize) => onSettingsChange?.({ ...hydrated, pageSize })}
        />

        <div className="space-y-1.5">
          <label htmlFor="sales-new-orders-date-period" className="text-xs font-semibold uppercase text-muted-foreground">
            {translate('sales.widgets.newOrders.settings.datePeriod', 'Date Period')}
          </label>
          <Select
            value={hydrated.datePeriod}
            onValueChange={(value) => {
              onSettingsChange?.({ ...hydrated, datePeriod: value as DatePeriodOption })
            }}
          >
            <SelectTrigger id="sales-new-orders-date-period" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="dashboard">{translate('sales.widgets.common.dashboardRange', 'Dashboard date range')}</SelectItem>
              <SelectItem value="last24h">{translate('sales.widgets.newOrders.settings.last24h', 'Last 24 hours')}</SelectItem>
              <SelectItem value="last7d">{translate('sales.widgets.newOrders.settings.last7d', 'Last 7 days')}</SelectItem>
              <SelectItem value="last30d">{translate('sales.widgets.newOrders.settings.last30d', 'Last 30 days')}</SelectItem>
              <SelectItem value="custom">{translate('sales.widgets.newOrders.settings.custom', 'Custom range')}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {hydrated.datePeriod === 'custom' ? (
          <div className="grid gap-3">
            <div className="space-y-1.5">
              <label htmlFor="sales-new-orders-custom-from" className="text-xs font-semibold uppercase text-muted-foreground">
                {translate('sales.widgets.newOrders.settings.customFrom', 'From')}
              </label>
              <input
                id="sales-new-orders-custom-from"
                type="date"
                value={toDateInputValue(hydrated.customFrom)}
                onChange={(event) => {
                  onSettingsChange?.({ ...hydrated, customFrom: event.target.value })
                }}
                onFocus={openNativeDatePicker}
                onClick={openNativeDatePicker}
                className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="sales-new-orders-custom-to" className="text-xs font-semibold uppercase text-muted-foreground">
                {translate('sales.widgets.newOrders.settings.customTo', 'To')}
              </label>
              <input
                id="sales-new-orders-custom-to"
                type="date"
                value={toDateInputValue(hydrated.customTo)}
                onChange={(event) => {
                  onSettingsChange?.({ ...hydrated, customTo: event.target.value })
                }}
                onFocus={openNativeDatePicker}
                onClick={openNativeDatePicker}
                className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  if (error) {
    return <p className="text-sm text-destructive">{error}</p>
  }

  if (loading) {
    return (
      <div className="flex h-32 items-center justify-center">
        <Spinner className="h-6 w-6 text-muted-foreground" />
      </div>
    )
  }

  if (!items.length) {
    return <EmptyState variant="subtle" size="sm" illustration={<EmptyStateIllustration kind="mercato-records" className="size-24" />} title={translate('sales.widgets.newOrders.empty', 'No orders found')} />
  }

  return (
    <div className="space-y-4">
      <ul className="space-y-0.5">
        {items.map((item) => (
          <WidgetListRow
            key={item.id}
            href={resolveDetailHref(item)}
            title={item.orderNumber}
            titleBadge={item.status ? <Tag variant="neutral">{formatGroupValueLabel(item.status, translate, item.status)}</Tag> : null}
            subtitle={item.customerName ?? translate('sales.widgets.newOrders.noCustomer', 'No customer')}
            value={
              <span data-testid={`sales-new-orders-amount-${item.id}`}>
                {formatRecurringTotalLabel(
                  formatAmount(item.grossAmount, item.currency, locale),
                  item.recurrenceFrequency ?? undefined,
                  translate,
                )}
              </span>
            }
            timestamp={formatWidgetRowTimestamp(item.createdAt, locale)}
          />
        ))}
      </ul>
      <WidgetSeeAllLink href="/backend/sales/orders" label={translate('sales.widgets.common.viewAll', 'View all')} />
    </div>
  )
}

export default SalesNewOrdersWidget
