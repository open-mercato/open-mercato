"use client"

import * as React from 'react'
import { AlertTriangle, CheckCircle2, HelpCircle, RefreshCw } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDateTime } from '@open-mercato/shared/lib/time'
import { schedulerExecutionBacklogSchema } from '../../../trigger-provider/health.js'
import type { SchedulerExecutionBacklog } from '../../../trigger-provider/types.js'
import { SchedulerIncidents } from './SchedulerIncidents.js'

export type TriggerStatusPayload = {
  provider: string
  mode: 'default' | 'explicit'
  state: 'healthy' | 'degraded' | 'unknown'
  observedAt: string | null
  reasonCode?: string
  executionBacklog?: SchedulerExecutionBacklog
}

const STATUS_BADGE_VARIANT: Record<TriggerStatusPayload['state'], StatusBadgeVariant> = {
  healthy: 'success',
  degraded: 'warning',
  unknown: 'neutral',
}

const NO_AUTH_REDIRECT_HEADERS = {
  'x-om-unauthorized-redirect': '0',
  'x-om-forbidden-redirect': '0',
} as const

function isTriggerStatusPayload(value: unknown): value is TriggerStatusPayload {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.provider === 'string'
    && (record.mode === 'default' || record.mode === 'explicit')
    && (record.state === 'healthy' || record.state === 'degraded' || record.state === 'unknown')
    && (record.observedAt === null || typeof record.observedAt === 'string')
    && (record.reasonCode === undefined || typeof record.reasonCode === 'string')
    && (record.executionBacklog === undefined || schedulerExecutionBacklogSchema.safeParse(record.executionBacklog).success)
  )
}

function StatusIcon({ state }: { state: TriggerStatusPayload['state'] }) {
  if (state === 'healthy') return <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
  if (state === 'degraded') return <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
  return <HelpCircle className="size-3.5 shrink-0" aria-hidden="true" />
}

export function TriggerStatusPanel() {
  const t = useT()
  const [status, setStatus] = React.useState<TriggerStatusPayload | null>(null)
  const [isHidden, setIsHidden] = React.useState(false)
  const [isRefreshing, setIsRefreshing] = React.useState(false)
  const [hasLoaded, setHasLoaded] = React.useState(false)
  const [requestFailed, setRequestFailed] = React.useState(false)
  const [showIncidents, setShowIncidents] = React.useState(false)
  const abortRef = React.useRef<AbortController | null>(null)

  const applyFallback = React.useCallback(() => {
    setRequestFailed(true)
    setStatus((prev) => ({
      provider: prev?.provider ?? '',
      mode: prev?.mode ?? 'default',
      state: 'unknown',
      observedAt: null,
      reasonCode: 'status_request_failed',
    }))
    setHasLoaded(true)
  }, [])

  const loadStatus = React.useCallback(async (fresh: boolean) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setIsRefreshing(true)
    setRequestFailed(false)

    try {
      const url = fresh ? '/api/scheduler/trigger-status?fresh=1' : '/api/scheduler/trigger-status'
      const call = await apiCall<TriggerStatusPayload>(url, {
        headers: NO_AUTH_REDIRECT_HEADERS,
        signal: controller.signal,
      })
      if (controller.signal.aborted) return

      if (call.status === 401 || call.status === 403) {
        setIsHidden(true)
        return
      }
      if (call.ok && isTriggerStatusPayload(call.result)) {
        setStatus(call.result)
        setHasLoaded(true)
        return
      }
      applyFallback()
    } catch {
      if (!controller.signal.aborted) applyFallback()
    } finally {
      if (!controller.signal.aborted) setIsRefreshing(false)
    }
  }, [applyFallback])

  React.useEffect(() => {
    void loadStatus(false)
    return () => { abortRef.current?.abort() }
  }, [loadStatus])

  if (isHidden) return null

  const state: TriggerStatusPayload['state'] = status?.state ?? 'unknown'
  const stateLabel = state === 'healthy'
    ? t('scheduler.trigger_status.state.healthy', 'Healthy')
    : state === 'degraded'
      ? t('scheduler.trigger_status.state.degraded', 'Degraded')
      : t('scheduler.trigger_status.state.unknown', 'Unknown')
  const modeLabel = status?.mode === 'explicit'
    ? t('scheduler.trigger_status.mode.explicit', 'Explicit')
    : t('scheduler.trigger_status.mode.default', 'Default')
  const observedLabel = status?.observedAt
    ? t('scheduler.trigger_status.last_checked', 'Last checked {time}', {
        time: formatDateTime(status.observedAt) ?? status.observedAt,
      })
    : t('scheduler.trigger_status.not_observed', 'No recent status observation')
  const alertTitle = state === 'degraded'
    ? t('scheduler.trigger_status.alert.degraded_title', 'Recurring trigger delivery needs attention')
    : requestFailed
      ? t('scheduler.trigger_status.alert.request_failed_title', 'Unable to verify recurring trigger status')
      : t('scheduler.trigger_status.alert.unknown_title', 'Recurring trigger status is currently unverified')
  const alertDescription = state === 'degraded'
    ? t('scheduler.trigger_status.alert.degraded_description', 'Run `mercato scheduler status` or inspect scheduler logs for details. The scheduled jobs list below remains available.')
    : t('scheduler.trigger_status.alert.unknown_description', 'Health data is temporarily unavailable. Use Refresh status to re-check or run `mercato scheduler status`. The scheduled jobs list below remains available.')
  const backlog = status?.executionBacklog
  const supportsIncidents = !!backlog || status?.reasonCode === 'attention_required'

  return (
    <section
      aria-labelledby="scheduler-trigger-status-heading"
      className="mb-4 rounded-lg border border-border bg-card p-4"
      data-testid="scheduler-trigger-status-panel"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="scheduler-trigger-status-heading" className="text-sm font-semibold text-foreground">
              {t('scheduler.trigger_status.heading', 'Recurring triggers')}
            </h2>
            <StatusBadge variant={STATUS_BADGE_VARIANT[state]} appearance="light" className="inline-flex items-center gap-1.5">
              <StatusIcon state={state} />
              <span>{stateLabel}</span>
            </StatusBadge>
          </div>
          <p className="text-xs text-muted-foreground">
            {status?.provider
              ? t('scheduler.trigger_status.subtitle', 'Provider: {provider} · Mode: {mode}', { provider: status.provider, mode: modeLabel })
              : t('scheduler.trigger_status.loading', 'Checking recurring trigger provider status...')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <span className="text-xs text-muted-foreground" aria-live="polite">
            {hasLoaded ? observedLabel : t('scheduler.trigger_status.checking', 'Checking status...')}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => { if (!isRefreshing) void loadStatus(true) }}
            aria-disabled={isRefreshing || undefined}
            aria-busy={isRefreshing || undefined}
          >
            <RefreshCw className={isRefreshing ? 'mr-1.5 size-3.5 animate-spin' : 'mr-1.5 size-3.5'} aria-hidden="true" />
            {t('scheduler.trigger_status.refresh', 'Refresh status')}
          </Button>
        </div>
      </div>

      {hasLoaded && state !== 'healthy' && (
        <Alert status={state === 'degraded' ? 'warning' : 'information'} style="lighter" size="default" className="mt-3">
          <AlertTitle>{alertTitle}</AlertTitle>
          <AlertDescription>
            <span>{alertDescription}</span>
            {status?.reasonCode ? (
              <span className="mt-1 block font-mono text-xs text-muted-foreground">
                {t('scheduler.trigger_status.reason_code', 'Reason code: {code}', { code: status.reasonCode })}
              </span>
            ) : null}
          </AlertDescription>
        </Alert>
      )}
      {backlog && (
        <Alert status={backlog.stalled ? 'warning' : 'information'} style="lighter" size="default" className="mt-3">
          <AlertTitle>
            {backlog.stalled
              ? t('scheduler.trigger_status.execution_stalled', 'Scheduler execution backlog is stalled')
              : t('scheduler.trigger_status.execution_backlog', 'Scheduler execution backlog')}
          </AlertTitle>
          <AlertDescription>
            {t('scheduler.trigger_status.unclaimed_count', 'Accepted jobs awaiting an execution worker: {count}', { count: backlog.count })}
            {backlog.oldestAgeMs !== null && (
              <span className="block">
                {t('scheduler.trigger_status.unclaimed_age', 'Oldest wait: {seconds} s', { seconds: Math.ceil(backlog.oldestAgeMs / 1000) })}
              </span>
            )}
          </AlertDescription>
        </Alert>
      )}
      {supportsIncidents && (
        <div className="mt-3">
          <Button type="button" variant="outline" size="sm" aria-expanded={showIncidents} onClick={() => setShowIncidents((show) => !show)}>
            {t('scheduler.incidents.review', 'Review scheduler incidents')}
          </Button>
          {showIncidents && <SchedulerIncidents />}
        </div>
      )}
    </section>
  )
}
