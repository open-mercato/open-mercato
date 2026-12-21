"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { WidgetListRow, WidgetPageSizeField, WidgetSeeAllLink, formatGroupValueLabel, formatWidgetRowTimestamp } from '@open-mercato/ui/backend/dashboard'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { DEFAULT_SETTINGS, hydrateNewDealsSettings, type CustomerNewDealsSettings } from './config'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { EmptyStateIllustration } from '@open-mercato/ui/primitives/empty-state-illustration'

const logger = createLogger('customers')

type NewDealItem = {
  id: string
  title: string | null
  status: string | null
  createdAt: string
}

async function loadNewDeals(settings: CustomerNewDealsSettings) {
  const params = new URLSearchParams({ limit: String(settings.pageSize) })
  const call = await apiCall<{ items?: unknown[]; error?: string; meta?: { degraded: boolean } }>(
    `/api/customers/dashboard/widgets/new-deals?${params.toString()}`,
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
    .map((item: unknown): NewDealItem | null => {
      if (!item || typeof item !== 'object') return null
      const data = item as any
      return {
        id: typeof data.id === 'string' ? data.id : null,
        title: typeof data.title === 'string' ? data.title : null,
        status: typeof data.status === 'string' ? data.status : null,
        createdAt: typeof data.createdAt === 'string' ? data.createdAt : '',
      }
    })
    .filter((item: NewDealItem | null): item is NewDealItem => !!item && !!item.id && !!item.createdAt)
  return { items, degraded: payload.meta?.degraded === true }
}

function resolveDetailHref(item: NewDealItem): string | null {
  if (!item.id) return null
  return `/backend/customers/deals/${encodeURIComponent(item.id)}`
}


const CustomerNewDealsWidget: React.FC<DashboardWidgetComponentProps<CustomerNewDealsSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const hydrated = React.useMemo(() => hydrateNewDealsSettings(settings), [settings])
  const [{ items, degraded }, setData] = React.useState<{ items: NewDealItem[]; degraded: boolean }>({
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
      setData(await loadNewDeals(hydrated))
    } catch (err) {
      logger.error('Failed to load new deals widget data', { err })
      setError(t('customers.widgets.newDeals.error'))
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
          label={t('customers.widgets.newDeals.settings.pageSize')}
          value={hydrated.pageSize}
          onChange={(pageSize) => onSettingsChange({ ...hydrated, pageSize })}
        />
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
        <EmptyState variant="subtle" size="sm" illustration={<EmptyStateIllustration kind="mercato-records" className="size-24" />} title={t('customers.widgets.newDeals.empty')} />
      ) : (
        <ul className="space-y-0.5">
          {items.map((item) => (
            <WidgetListRow
              key={item.id}
              href={resolveDetailHref(item)}
              title={item.title ?? t('customers.widgets.newDeals.untitled')}
              subtitle={formatGroupValueLabel(item.status, t, t('customers.widgets.common.unknown'))}
              timestamp={formatWidgetRowTimestamp(item.createdAt, locale)}
              timestampFallback={t('customers.widgets.common.unknownDate')}
            />
          ))}
        </ul>
      )}
      {!error && !loading && items.length > 0 ? <WidgetSeeAllLink href="/backend/customers/deals" label={t('customers.widgets.common.viewAll')} /> : null}
    </div>
  )
}

export default CustomerNewDealsWidget
