"use client"

import * as React from 'react'
import Link from 'next/link'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { WidgetListRow, WidgetPageSizeField, formatWidgetRowTimestamp } from '@open-mercato/ui/backend/dashboard'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { DEFAULT_SETTINGS, hydrateCustomerTodoSettings, type CustomerTodoWidgetSettings } from './config'
import { resolveExampleIntegrationHref } from '../../../lib/interactionCompatibility'
import { resolveTodoHref } from '../../../components/detail/utils'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { EmptyStateIllustration } from '@open-mercato/ui/primitives/empty-state-illustration'

const logger = createLogger('customers')

type TodoLinkSummary = {
  id: string
  todoId: string
  todoSource: string
  todoTitle: string | null
  createdAt: string
  _integrations?: {
    example?: {
      href?: string | null
    }
    [key: string]: unknown
  }
  entity: {
    id: string | null
    displayName: string | null
    kind: string | null
  }
}

async function loadTodos(settings: CustomerTodoWidgetSettings): Promise<TodoLinkSummary[]> {
  const params = new URLSearchParams({
    limit: String(settings.pageSize),
  })
  const call = await apiCall<{ items?: unknown[]; error?: string }>(
    `/api/customers/dashboard/widgets/customer-todos?${params.toString()}`,
  )
  if (!call.ok) {
    const message =
      typeof (call.result as Record<string, unknown> | null)?.error === 'string'
        ? ((call.result as Record<string, unknown>).error as string)
        : `Request failed with status ${call.status}`
    throw new Error(message)
  }
  const payload = call.result ?? {}
  const rawItems = Array.isArray((payload as { items?: unknown }).items)
    ? ((payload as { items: unknown[] }).items)
    : []
  return rawItems
    .map((item): TodoLinkSummary | null => {
      if (!item || typeof item !== 'object') return null
      const data = item as any
      const entity = data.entity ?? {}
      return {
        id: typeof data.id === 'string' ? data.id : null,
        todoId: typeof data.todoId === 'string' ? data.todoId : '',
        todoSource: typeof data.todoSource === 'string' ? data.todoSource : '',
        todoTitle: typeof data.todoTitle === 'string' ? data.todoTitle : null,
        createdAt: typeof data.createdAt === 'string' ? data.createdAt : '',
        _integrations: data._integrations && typeof data._integrations === 'object'
          ? (data._integrations as TodoLinkSummary['_integrations'])
          : undefined,
        entity: {
          id: typeof entity.id === 'string' ? entity.id : null,
          displayName: typeof entity.displayName === 'string' ? entity.displayName : null,
          kind: typeof entity.kind === 'string' ? entity.kind : null,
        },
      }
    })
    .filter((item): item is TodoLinkSummary => !!item && !!item.id)
}


function resolveDetailHref(entity: { id: string | null; kind: string | null } | null | undefined): string | null {
  if (!entity?.id) return null
  if (entity.kind === 'company') return `/backend/customers/companies-v2/${encodeURIComponent(entity.id)}`
  if (entity.kind === 'person') return `/backend/customers/people-v2/${encodeURIComponent(entity.id)}`
  return `/backend/customers/people-v2/${encodeURIComponent(entity.id)}`
}

const CustomerTodosWidget: React.FC<DashboardWidgetComponentProps<CustomerTodoWidgetSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const hydrated = React.useMemo(() => hydrateCustomerTodoSettings(settings), [settings])
  const [items, setItems] = React.useState<TodoLinkSummary[]>([])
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
      const data = await loadTodos(hydrated)
      setItems(data)
    } catch (err) {
      logger.error('Failed to load customer todos widget data', { err })
      setError(t('customers.widgets.todos.error'))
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
          label={t('customers.widgets.todos.settings.pageSize')}
          value={hydrated.pageSize}
          onChange={(pageSize) => onSettingsChange({ ...hydrated, pageSize })}
        />
        <p className="text-xs text-muted-foreground">{t('customers.widgets.todos.settings.help')}</p>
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
      ) : items.length === 0 ? (
        <EmptyState variant="subtle" size="sm" illustration={<EmptyStateIllustration kind="mercato-records" className="size-24" />} title={t('customers.widgets.todos.empty')} />
      ) : (
        <ul className="space-y-0.5">
          {items.map((item) => {
            const href = resolveDetailHref(item.entity)
            const exampleHref = resolveExampleIntegrationHref(item)
            const taskHref = exampleHref ?? resolveTodoHref(item.todoSource, item.todoId)
            return (
              <WidgetListRow
                key={item.id}
                href={taskHref ?? href}
                title={item.todoTitle ?? t('customers.widgets.todos.untitled')}
                subtitle={item.entity.displayName ?? t('customers.widgets.common.unknown')}
                timestamp={formatWidgetRowTimestamp(item.createdAt, locale)}
                timestampFallback={t('customers.widgets.common.unknownDate')}
                footer={taskHref && href ? (
                  <Link className="text-muted-foreground transition-colors hover:text-foreground hover:underline" href={href}>
                    {t('customers.widgets.common.viewRecord')}
                  </Link>
                ) : null}
              />
            )
          })}
        </ul>
      )}
    </div>
  )
}

export default CustomerTodosWidget
