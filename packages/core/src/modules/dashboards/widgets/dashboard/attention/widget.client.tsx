"use client"

import { buildUpsertOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'

import * as React from 'react'
import Link from 'next/link'
import { AlarmClock, AlertTriangle, ArrowRight, CircleAlert, EyeOff, Info, type LucideIcon } from 'lucide-react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { EmptyStateIllustration } from '@open-mercato/ui/primitives/empty-state-illustration'
import type { AttentionItem, AttentionResult } from '../../../lib/attention'
import type { DashboardAttentionStateInput } from '../../../data/validators'

const logger = createLogger('dashboards').child({ component: 'attention-widget' })

const MUTATION_CONTEXT_ID = 'dashboards-attention-widget'
const SNOOZE_HOURS = 24

const SEVERITY_ICON: Record<'high' | 'medium' | 'low', LucideIcon> = {
  high: AlertTriangle,
  medium: CircleAlert,
  low: Info,
}

const SEVERITY_VARIANT: Record<AttentionItem['severity'], StatusBadgeVariant> = {
  high: 'error',
  medium: 'warning',
  low: 'info',
}

type AttentionMutationContext = {
  formId: string
  resourceKind: string
  resourceId: string
  retryLastMutation: () => Promise<boolean>
}

const AttentionWidgetClient: React.FC<DashboardWidgetComponentProps<Record<string, never>>> = ({
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const [data, setData] = React.useState<AttentionResult | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [pendingId, setPendingId] = React.useState<string | null>(null)
  const { runMutation, retryLastMutation } = useGuardedMutation<AttentionMutationContext>({
    contextId: MUTATION_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const refresh = React.useCallback(async () => {
    onRefreshStateChange?.(true)
    setLoading(true)
    setError(null)
    try {
      const call = await apiCall<AttentionResult>('/api/dashboards/attention')
      if (!call.ok || !call.result) throw new Error(`[internal] Failed to load attention items (${call.status})`)
      setData(call.result)
    } catch (err) {
      logger.error('Failed to load attention items', { err })
      setError(t('dashboards.widgets.attention.error', 'Failed to load items that need attention'))
    } finally {
      setLoading(false)
      onRefreshStateChange?.(false)
    }
  }, [onRefreshStateChange, t])

  React.useEffect(() => {
    refresh().catch(() => {})
  }, [refresh, refreshToken])

  const updateState = React.useCallback(async (item: AttentionItem, payload: DashboardAttentionStateInput, message: string) => {
    setPendingId(item.id)
    try {
      await runMutation({
        headerMode: 'request-local',
        operation: async (requestHeaders) => {
          const call = await apiCall('/api/dashboards/attention/state', {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...requestHeaders, ...buildUpsertOptimisticLockHeader(item.updatedAt) },
            body: JSON.stringify(payload),
          }, { inheritScopedHeaders: false })
          if (!call.ok) throw Object.assign(new Error(`[internal] Failed to update attention state (${call.status})`), { status: call.status, body: call.result })
          return call
        },
        context: { formId: MUTATION_CONTEXT_ID, resourceKind: 'dashboards.attentionStates', resourceId: item.id, retryLastMutation },
        mutationPayload: payload,
      })
      setData((current) => current
        ? { items: current.items.filter((entry) => entry.id !== item.id), hiddenCount: current.hiddenCount + 1 }
        : current)
      flash(message, 'info')
    } catch (err) {
      if (surfaceRecordConflict(err, t, { onRefresh: () => { void refresh() } })) return
      logger.error('Failed to update attention state', { err })
      flash(t('dashboards.widgets.attention.updateError', 'Could not update this item'), 'error')
    } finally {
      setPendingId(null)
    }
  }, [refresh, retryLastMutation, runMutation, t])

  if (loading && !data) {
    return (
      <div className="flex h-24 items-center justify-center">
        <Spinner className="h-6 w-6 text-muted-foreground" />
      </div>
    )
  }

  if (error) {
    return (
      <ErrorMessage
        label={error}
        action={(
          <Button type="button" size="sm" variant="outline" onClick={() => refresh().catch(() => {})}>
            {t('dashboards.widgets.attention.retry', 'Retry')}
          </Button>
        )}
      />
    )
  }

  const items = data?.items ?? []

  if (items.length === 0) {
    return (
      <EmptyState
        variant="subtle"
        size="sm"
        illustration={<EmptyStateIllustration kind="mercato-records" className="size-24" />}
        title={t('dashboards.widgets.attention.empty', 'Nothing needs your attention right now.')}
        description={data && data.hiddenCount > 0
          ? t('dashboards.widgets.attention.hidden', 'Snoozed or hidden items: {count}', { count: data.hiddenCount })
          : undefined}
      />
    )
  }

  return (
    <div className="space-y-2" data-slot="attention-queue">
      <ul className="space-y-2">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-3 rounded-xl bg-muted/40 px-4 py-3" data-attention-id={item.id}>
            <StatusBadge variant={SEVERITY_VARIANT[item.severity]}>
              <span className="inline-flex items-center gap-1">
                {React.createElement(SEVERITY_ICON[item.severity], { className: 'size-3', 'aria-hidden': true })}
                {item.severity === 'high'
                  ? t('dashboards.widgets.attention.severity.high', 'High')
                  : item.severity === 'medium'
                    ? t('dashboards.widgets.attention.severity.medium', 'Medium')
                    : t('dashboards.widgets.attention.severity.low', 'Low')}
              </span>
            </StatusBadge>
            <p className="min-w-0 flex-1 basis-40 text-sm text-foreground">
              {t(item.labelKey, item.labelFallback, { count: item.count })}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button asChild size="sm" variant="outline">
                <Link href={item.href}>
                  {t('dashboards.widgets.attention.actions.review', 'Review')}
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
              </Button>
              <SimpleTooltip content={t('dashboards.widgets.attention.actions.snooze', 'Snooze 1 day')}>
                <IconButton
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pendingId === item.id}
                  aria-label={t('dashboards.widgets.attention.actions.snooze', 'Snooze 1 day')}
                  onClick={() => updateState(
                    item,
                    { ruleId: item.id, action: 'snooze', hours: SNOOZE_HOURS },
                    t('dashboards.widgets.attention.snoozed', 'Snoozed until tomorrow'),
                  )}
                >
                  <AlarmClock className="size-4" aria-hidden="true" />
                </IconButton>
              </SimpleTooltip>
              <SimpleTooltip content={t('dashboards.widgets.attention.actions.dismiss', 'Hide until new')}>
                <IconButton
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pendingId === item.id}
                  aria-label={t('dashboards.widgets.attention.actions.dismiss', 'Hide until new')}
                  onClick={() => updateState(
                    item,
                    { ruleId: item.id, action: 'dismiss', count: item.count },
                    t('dashboards.widgets.attention.dismissed', 'Hidden until new records appear'),
                  )}
                >
                  <EyeOff className="size-4" aria-hidden="true" />
                </IconButton>
              </SimpleTooltip>
            </div>
          </li>
        ))}
      </ul>
      {data && data.hiddenCount > 0 ? (
        <p className="text-xs text-muted-foreground">
          {t('dashboards.widgets.attention.hidden', 'Snoozed or hidden items: {count}', { count: data.hiddenCount })}
        </p>
      ) : null}
    </div>
  )
}

export default AttentionWidgetClient
