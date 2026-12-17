"use client"

import * as React from 'react'
import Link from 'next/link'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { formatRelativeTime } from '@open-mercato/shared/lib/time'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { DEFAULT_SETTINGS, hydrateSalesNewOrdersSettings, type DatePeriodOption, type SalesNewOrdersSettings } from './config'
import { readString, toDateInputValue, openNativeDatePicker, formatAmount } from '../shared'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { SALES_RECURRENCE_FREQUENCIES, type SalesRecurrenceFrequency } from '../../../lib/recurrence'
import { formatRecurringTotalLabel } from '../../../lib/recurrenceLabel'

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

async function loadNewOrders(settings: SalesNewOrdersSettings): Promise<NewOrderItem[]> {
  const params = new URLSearchParams({
    limit: String(settings.pageSize),
    datePeriod: settings.datePeriod,
  })
  if (settings.datePeriod === 'custom') {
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
}) => {
  const translate = useT()
  const appLocale = useLocale()
  const hydrated = React.useMemo(() => hydrateSalesNewOrdersSettings(settings), [settings])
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
      const data = await loadNewOrders(hydrated)
      setItems(data)
    } catch (err) {
      logger.error('Failed to load new orders widget data', { err })
      setError(translate('sales.widgets.newOrders.error', 'Failed to load orders'))
    } finally {
      setLoading(false)
      onRefreshStateChange?.(false)
    }
  }, [hydrated, onRefreshStateChange, translate])

  React.useEffect(() => {
    refresh().catch(() => {})
  }, [refresh, refreshToken])

  if (mode === 'settings') {
    return (
      <div className="space-y-4 text-sm">
        <div className="space-y-1.5">
          <label htmlFor="sales-new-orders-page-size" className="text-xs font-semibold uppercase text-muted-foreground">
            {translate('sales.widgets.newOrders.settings.pageSize', 'Number of Orders')}
          </label>
          <Input
            id="sales-new-orders-page-size"
            type="number"
            min={1}
            max={20}
            className="w-24"
            value={hydrated.pageSize}
            onChange={(event) => {
              const next = Number(event.target.value)
              if (!Number.isFinite(next)) return
              const clamped = Math.min(20, Math.max(1, Math.floor(next)))
              onSettingsChange?.({ ...hydrated, pageSize: clamped })
            }}
          />
        </div>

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
    return <p className="text-sm text-muted-foreground">{translate('sales.widgets.newOrders.empty', 'No orders found')}</p>
  }

  return (
    <ul className="space-y-3">
      {items.map((item) => {
        const detailHref = resolveDetailHref(item)
        const amountLabel = formatRecurringTotalLabel(
          formatAmount(item.grossAmount, item.currency, locale),
          item.recurrenceFrequency ?? undefined,
          translate,
        )
        const createdLabel = formatRelativeTime(item.createdAt, { locale: appLocale, translate }) ?? ''
        return (
          <li key={item.id} className="rounded-md border p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  {detailHref ? (
                    <Link href={detailHref} className="text-sm font-semibold text-foreground hover:underline">
                      {item.orderNumber}
                    </Link>
                  ) : (
                    <span className="text-sm font-semibold text-foreground">{item.orderNumber}</span>
                  )}
                  {item.status ? (
                    <Badge variant="outline" className="text-xs">
                      {item.status}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">
                  {item.customerName ?? translate('sales.widgets.newOrders.noCustomer', 'No customer')}
                </p>
                <p className="text-xs text-muted-foreground">{createdLabel}</p>
              </div>
              <div className="text-right">
                <p className="text-sm font-semibold" data-testid={`sales-new-orders-amount-${item.id}`}>{amountLabel}</p>
              </div>
            </div>
          </li>
        )
      })}
    </ul>
  )
}

export default SalesNewOrdersWidget
