"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { WidgetListRow, WidgetPageSizeField, WidgetSeeAllLink, formatWidgetRowTimestamp } from '@open-mercato/ui/backend/dashboard'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  DEFAULT_SETTINGS,
  hydrateNewCustomersSettings,
  type CustomerNewCustomersSettings,
} from './config'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { EmptyStateIllustration } from '@open-mercato/ui/primitives/empty-state-illustration'

const logger = createLogger('customers')

type NewCustomerItem = {
  id: string
  displayName: string | null
  kind: string | null
  createdAt: string
}

async function loadNewCustomers(settings: CustomerNewCustomersSettings) {
  const params = new URLSearchParams({
    limit: String(settings.pageSize),
  })
  if (settings.kind !== 'all') {
    params.set('kind', settings.kind)
  }
  const call = await apiCall<{ items?: unknown[]; error?: string; meta?: { degraded: boolean } }>(
    `/api/customers/dashboard/widgets/new-customers?${params.toString()}`,
  )
  if (!call.ok) {
    const message =
      typeof (call.result as Record<string, unknown> | null)?.error === 'string'
        ? ((call.result as Record<string, unknown>).error as string)
        : `Request failed with status ${call.status}`
    throw new Error(message)
  }
  const payload = call.result ?? {}
  const rawItems = Array.isArray((payload as { items?: unknown[] }).items)
    ? (payload as { items: unknown[] }).items
    : []
  const items = rawItems
    .map((item: unknown): NewCustomerItem | null => {
      if (!item || typeof item !== 'object') return null
      const data = item as any
      return {
        id: typeof data.id === 'string' ? data.id : null,
        displayName: typeof data.displayName === 'string' ? data.displayName : null,
        kind: typeof data.kind === 'string' ? data.kind : null,
        createdAt: typeof data.createdAt === 'string' ? data.createdAt : '',
      }
    })
    .filter((item: NewCustomerItem | null): item is NewCustomerItem => !!item && !!item.id && !!item.createdAt)
  return { items, degraded: payload.meta?.degraded === true }
}

function resolveDetailHref(item: NewCustomerItem): string | null {
  if (!item.id || !item.kind) return null
  if (item.kind === 'company') return `/backend/customers/companies-v2/${encodeURIComponent(item.id)}`
  if (item.kind === 'person') return `/backend/customers/people-v2/${encodeURIComponent(item.id)}`
  return null
}


function formatKind(kind: string | null, t: (key: string) => string): string {
  if (kind === 'person') return t('customers.widgets.newCustomers.kind.person')
  if (kind === 'company') return t('customers.widgets.newCustomers.kind.company')
  return t('customers.widgets.newCustomers.kind.unknown')
}

const CustomerNewCustomersWidget: React.FC<DashboardWidgetComponentProps<CustomerNewCustomersSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const hydrated = React.useMemo(() => hydrateNewCustomersSettings(settings), [settings])
  const [{ items, degraded }, setData] = React.useState<{ items: NewCustomerItem[]; degraded: boolean }>({
    items: [],
    degraded: false,
  })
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
      setData(await loadNewCustomers(hydrated))
    } catch (err) {
      logger.error('Failed to load new customers widget data', { err })
      setError(t('customers.widgets.newCustomers.error'))
    } finally {
      setLoading(false)
      onRefreshStateChange?.(false)
    }
  }, [hydrated, onRefreshStateChange, t])

  React.useEffect(() => {
    if (mode !== 'view') return
    refresh().catch(() => {})
  }, [mode, refresh, refreshToken])

  if (mode === 'settings') {
    return (
      <div className="space-y-4 text-sm">
        <WidgetPageSizeField
          label={t('customers.widgets.newCustomers.settings.pageSize')}
          value={hydrated.pageSize}
          onChange={(pageSize) => onSettingsChange({ ...hydrated, pageSize })}
        />
        <div className="space-y-1.5">
          <label htmlFor="customer-new-customers-kind" className="text-xs font-semibold uppercase text-muted-foreground">
            {t('customers.widgets.newCustomers.settings.kind')}
          </label>
          <Select
            value={hydrated.kind}
            onValueChange={(value) => {
              if (value === 'person' || value === 'company' || value === 'all') {
                onSettingsChange({ ...hydrated, kind: value })
              }
            }}
          >
            <SelectTrigger id="customer-new-customers-kind" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('customers.widgets.newCustomers.filters.all')}</SelectItem>
              <SelectItem value="person">{t('customers.widgets.newCustomers.filters.person')}</SelectItem>
              <SelectItem value="company">{t('customers.widgets.newCustomers.filters.company')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {!loading && !error && degraded && (
        <Alert status="warning">
          <AlertDescription>{t('api.errors.serviceUnavailable')}</AlertDescription>
        </Alert>
      )}
      {error ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : loading ? (
        <div className="flex h-32 items-center justify-center">
          <Spinner className="h-6 w-6 text-muted-foreground" />
        </div>
      ) : items.length === 0 ? (
        <EmptyState variant="subtle" size="sm" illustration={<EmptyStateIllustration kind="mercato-records" className="size-24" />} title={t('customers.widgets.newCustomers.empty')} />
      ) : (
        <ul className="space-y-0.5">
          {items.map((item) => (
            <WidgetListRow
              key={item.id}
              href={resolveDetailHref(item)}
              title={item.displayName ?? t('customers.widgets.common.unknown')}
              subtitle={formatKind(item.kind, t)}
              timestamp={formatWidgetRowTimestamp(item.createdAt, locale)}
              timestampFallback={t('customers.widgets.common.unknownDate')}
            />
          ))}
        </ul>
      )}
      {!error && !loading && items.length > 0 ? <WidgetSeeAllLink href="/backend/customers/people" label={t('customers.widgets.common.viewAll')} /> : null}
    </div>
  )
}

export default CustomerNewCustomersWidget
