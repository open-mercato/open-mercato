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
import { DEFAULT_SETTINGS, hydrateSalesNewQuotesSettings, type DatePeriodOption, type SalesNewQuotesSettings } from './config'
import { readString, toDateInputValue, openNativeDatePicker, formatAmount } from '../shared'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { EmptyStateIllustration } from '@open-mercato/ui/primitives/empty-state-illustration'

const logger = createLogger('sales')

type NewQuoteItem = {
  id: string
  quoteNumber: string
  status: string | null
  customerName: string | null
  customerEntityId: string | null
  netAmount: string
  grossAmount: string
  currency: string | null
  createdAt: string
  validFrom: string | null
  validUntil: string | null
  convertedOrderId: string | null
}

type NewQuotesApiPayload = {
  items?: unknown[]
  error?: string
}

function parseNewQuoteItems(payload: NewQuotesApiPayload | null): NewQuoteItem[] {
  const rawItems = Array.isArray(payload?.items) ? payload?.items : []
  return rawItems
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const data = item as Record<string, unknown>
      const id = readString(data.id)
      const quoteNumber = readString(data.quoteNumber)
      const createdAt = readString(data.createdAt)
      if (!id || !quoteNumber || !createdAt) return null
      return {
        id,
        quoteNumber,
        status: readString(data.status),
        customerName: readString(data.customerName),
        customerEntityId: readString(data.customerEntityId),
        netAmount: readString(data.netAmount) ?? '0',
        grossAmount: readString(data.grossAmount) ?? '0',
        currency: readString(data.currency),
        createdAt,
        validFrom: readString(data.validFrom),
        validUntil: readString(data.validUntil),
        convertedOrderId: readString(data.convertedOrderId),
      }
    })
    .filter((item): item is NewQuoteItem => !!item)
}

type DashboardRange = { from: string; to: string } | null

async function loadNewQuotes(settings: SalesNewQuotesSettings, dashboardRange: DashboardRange): Promise<NewQuoteItem[]> {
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

  const call = await apiCall<NewQuotesApiPayload>(`/api/sales/dashboard/widgets/new-quotes?${params.toString()}`)
  if (!call.ok) {
    const message =
      typeof (call.result as Record<string, unknown> | null)?.error === 'string'
        ? ((call.result as Record<string, unknown>).error as string)
        : `Request failed with status ${call.status}`
    throw new Error(message)
  }
  return parseNewQuoteItems(call.result ?? null)
}

function resolveDetailHref(item: NewQuoteItem): string | null {
  return item.id ? `/backend/sales/quotes/${encodeURIComponent(item.id)}` : null
}


const SalesNewQuotesWidget: React.FC<DashboardWidgetComponentProps<SalesNewQuotesSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
  context,
}) => {
  const translate = useT()
  const hydrated = React.useMemo(() => hydrateSalesNewQuotesSettings(settings), [settings])
  const rangeFrom = context?.dateRange?.from ?? null
  const rangeTo = context?.dateRange?.to ?? null
  const dashboardRange = React.useMemo<DashboardRange>(() => (rangeFrom && rangeTo ? { from: rangeFrom, to: rangeTo } : null), [rangeFrom, rangeTo])
  const [items, setItems] = React.useState<NewQuoteItem[]>([])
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
      const data = await loadNewQuotes(hydrated, dashboardRange)
      setItems(data)
    } catch (err) {
      logger.error('Failed to load new quotes widget data', { err })
      setError(translate('sales.widgets.newQuotes.error', 'Failed to load quotes'))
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
          label={translate('sales.widgets.newQuotes.settings.pageSize', 'Number of Quotes')}
          value={hydrated.pageSize}
          onChange={(pageSize) => onSettingsChange?.({ ...hydrated, pageSize })}
        />

        <div className="space-y-1.5">
          <label htmlFor="sales-new-quotes-date-period" className="text-xs font-semibold uppercase text-muted-foreground">
            {translate('sales.widgets.newQuotes.settings.datePeriod', 'Date Period')}
          </label>
          <Select
            value={hydrated.datePeriod}
            onValueChange={(value) => {
              onSettingsChange?.({ ...hydrated, datePeriod: value as DatePeriodOption })
            }}
          >
            <SelectTrigger id="sales-new-quotes-date-period" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="dashboard">{translate('sales.widgets.common.dashboardRange', 'Dashboard date range')}</SelectItem>
              <SelectItem value="last24h">{translate('sales.widgets.newQuotes.settings.last24h', 'Last 24 hours')}</SelectItem>
              <SelectItem value="last7d">{translate('sales.widgets.newQuotes.settings.last7d', 'Last 7 days')}</SelectItem>
              <SelectItem value="last30d">{translate('sales.widgets.newQuotes.settings.last30d', 'Last 30 days')}</SelectItem>
              <SelectItem value="custom">{translate('sales.widgets.newQuotes.settings.custom', 'Custom range')}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {hydrated.datePeriod === 'custom' ? (
          <div className="grid gap-3">
            <div className="space-y-1.5">
              <label htmlFor="sales-new-quotes-custom-from" className="text-xs font-semibold uppercase text-muted-foreground">
                {translate('sales.widgets.newQuotes.settings.customFrom', 'From')}
              </label>
              <input
                id="sales-new-quotes-custom-from"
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
              <label htmlFor="sales-new-quotes-custom-to" className="text-xs font-semibold uppercase text-muted-foreground">
                {translate('sales.widgets.newQuotes.settings.customTo', 'To')}
              </label>
              <input
                id="sales-new-quotes-custom-to"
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
    return <EmptyState variant="subtle" size="sm" illustration={<EmptyStateIllustration kind="mercato-files" className="size-24" />} title={translate('sales.widgets.newQuotes.empty', 'No quotes found')} />
  }

  return (
    <div className="space-y-4">
      <ul className="space-y-0.5">
        {items.map((item) => (
          <WidgetListRow
            key={item.id}
            href={resolveDetailHref(item)}
            title={item.quoteNumber}
            titleBadge={item.status ? <Tag variant="neutral">{formatGroupValueLabel(item.status, translate, item.status)}</Tag> : null}
            subtitle={item.customerName ?? translate('sales.widgets.newQuotes.noCustomer', 'No customer')}
            value={formatAmount(item.grossAmount, item.currency, locale)}
            timestamp={formatWidgetRowTimestamp(item.createdAt, locale)}
          />
        ))}
      </ul>
      <WidgetSeeAllLink href="/backend/sales/quotes" label={translate('sales.widgets.common.viewAll', 'View all')} />
    </div>
  )
}

export default SalesNewQuotesWidget
