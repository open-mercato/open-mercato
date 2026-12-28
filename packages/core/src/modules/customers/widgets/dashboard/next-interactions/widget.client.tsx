"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { WidgetListRow, WidgetPageSizeField, formatWidgetRowTimestamp } from '@open-mercato/ui/backend/dashboard'
import { formatRelativeTime } from '@open-mercato/shared/lib/time'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  DEFAULT_SETTINGS,
  hydrateNextInteractionsSettings,
  type CustomerNextInteractionsSettings,
} from './config'
import { renderDictionaryColor, renderDictionaryIcon } from '../../../lib/dictionaries'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { EmptyStateIllustration } from '@open-mercato/ui/primitives/empty-state-illustration'

const logger = createLogger('customers')

type NextInteractionItem = {
  id: string
  displayName: string | null
  kind: string | null
  nextInteractionAt: string | null
  nextInteractionName: string | null
  nextInteractionIcon: string | null
  nextInteractionColor: string | null
  organizationId: string | null
}

type ApiResponse = {
  items: NextInteractionItem[]
  now?: string
}

// NOTE(SPEC-046b): This widget reads from next_interaction_* projection fields
// on CustomerEntity. These fields are now maintained by the interaction
// projection recompute service (lib/interactionProjection.ts).
async function loadNextInteractions(settings: CustomerNextInteractionsSettings): Promise<ApiResponse> {
  const params = new URLSearchParams({
    limit: String(settings.pageSize),
    includePast: settings.includePast ? 'true' : 'false',
  })
  const call = await apiCall<ApiResponse>(`/api/customers/dashboard/widgets/next-interactions?${params.toString()}`)
  if (!call.ok) {
    const rawError = (call.result as Record<string, unknown> | null)?.error
    const message =
      typeof rawError === 'string'
        ? rawError
        : `Request failed with status ${call.status}`
    throw new Error(message)
  }
  const payloadData = (call.result ?? {}) as Record<string, unknown>
  const now = typeof payloadData.now === 'string' ? payloadData.now : undefined
  const rawItems = Array.isArray(payloadData.items) ? payloadData.items : []
  const items = rawItems
    .map((item): NextInteractionItem | null => {
      if (!item || typeof item !== 'object') return null
      const data = item as Record<string, unknown>
      const id = typeof data.id === 'string' ? data.id : null
      if (!id) return null
      return {
        id,
        displayName: typeof data.displayName === 'string' ? data.displayName : null,
        kind: typeof data.kind === 'string' ? data.kind : null,
        nextInteractionAt: typeof data.nextInteractionAt === 'string' ? data.nextInteractionAt : null,
        nextInteractionName: typeof data.nextInteractionName === 'string' ? data.nextInteractionName : null,
        nextInteractionIcon: typeof data.nextInteractionIcon === 'string' ? data.nextInteractionIcon : null,
        nextInteractionColor: typeof data.nextInteractionColor === 'string' ? data.nextInteractionColor : null,
        organizationId: typeof data.organizationId === 'string' ? data.organizationId : null,
      }
    })
    .filter((item): item is NextInteractionItem => !!item && !!item.id)

  return { items, now }
}

function resolveDetailHref(item: NextInteractionItem): string | null {
  if (!item.id || !item.kind) return null
  if (item.kind === 'company') return `/backend/customers/companies-v2/${encodeURIComponent(item.id)}`
  if (item.kind === 'person') return `/backend/customers/people-v2/${encodeURIComponent(item.id)}`
  return null
}


const CustomerNextInteractionsWidget: React.FC<DashboardWidgetComponentProps<CustomerNextInteractionsSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const hydrated = React.useMemo(() => hydrateNextInteractionsSettings(settings), [settings])
  const [data, setData] = React.useState<NextInteractionItem[]>([])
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
      const response = await loadNextInteractions(hydrated)
      setData(response.items)
    } catch (err) {
      logger.error('Failed to load next interactions widget data', { err })
      setError(t('customers.widgets.nextInteractions.error'))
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
          label={t('customers.widgets.nextInteractions.settings.pageSize')}
          value={hydrated.pageSize}
          onChange={(pageSize) => onSettingsChange({ ...hydrated, pageSize })}
        />
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={hydrated.includePast}
            onChange={(event) => onSettingsChange({ ...hydrated, includePast: event.target.checked })}
          />
          {t('customers.widgets.nextInteractions.settings.includePast')}
        </label>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {error ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : loading ? (
        <div className="flex h-32 items-center justify-center">
          <Spinner className="h-6 w-6 text-muted-foreground" />
        </div>
      ) : data.length === 0 ? (
        <EmptyState variant="subtle" size="sm" illustration={<EmptyStateIllustration kind="mercato-messages" className="size-24" />} title={t('customers.widgets.nextInteractions.empty')} />
      ) : (
        <ul className="space-y-0.5">
          {data.map((item) => {
            const relative = formatRelativeTime(item.nextInteractionAt, { locale }) ?? ''
            return (
              <WidgetListRow
                key={item.id}
                href={resolveDetailHref(item)}
                leading={item.nextInteractionIcon ? (
                  <span className="inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-card">
                    {renderDictionaryIcon(item.nextInteractionIcon, 'h-4 w-4')}
                  </span>
                ) : null}
                title={item.displayName ?? t('customers.widgets.common.unknown')}
                subtitle={item.nextInteractionName ?? undefined}
                timestamp={formatWidgetRowTimestamp(item.nextInteractionAt, locale)}
                timestampFallback={t('customers.widgets.common.unknownDate')}
                timeSecondary={relative || undefined}
                trailingAccessory={item.nextInteractionColor
                  ? renderDictionaryColor(item.nextInteractionColor, 'h-3 w-3 rounded-full border border-border')
                  : undefined}
              />
            )
          })}
        </ul>
      )}
    </div>
  )
}

export default CustomerNextInteractionsWidget
