"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'

type MaterializationEntry = {
  id: string
  params: Record<string, unknown>
  status: 'fresh' | 'stale' | 'refreshing' | 'failed'
  asOf: string | null
  nextRefreshAt: string
  lastError: string | null
  rowCount: number | null
  servesViewer: boolean
}

type MaterializationState = {
  policy: { refreshPolicy: 'interval' | 'on_change'; intervalMinutes?: number; parameterSets?: Record<string, unknown>[] } | null
  cacheTtlSeconds: number | null
  entries: MaterializationEntry[]
}

type PolicyChoice = 'off' | 'interval' | 'on_change'

export type PerformanceSettingsProps = {
  reportId: string
  reportType: string
  canEdit: boolean
  canMaterialize: boolean
  /** Version of the report row, sent with the cache duration save. */
  reportUpdatedAt?: string | null
  /** Called after a save that changed the report row, so the editor picks up its new version. */
  onReportSaved?: () => void
}

const STATUS_VARIANT: Record<MaterializationEntry['status'], 'success' | 'warning' | 'info' | 'error'> = {
  fresh: 'success',
  stale: 'warning',
  refreshing: 'info',
  failed: 'error',
}

function formatTime(value: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString()
}

/** Report settings: result-cache TTL and materialised (precomputed) results. */
export function PerformanceSettings({ reportId, reportType, canEdit, canMaterialize, reportUpdatedAt, onReportSaved }: PerformanceSettingsProps) {
  const t = useT()
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({ contextId: 'reports.report.performance' })
  const [state, setState] = React.useState<MaterializationState | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const ttlInputId = React.useId()
  const [ttlMinutes, setTtlMinutes] = React.useState('')
  const [policy, setPolicy] = React.useState<PolicyChoice>('off')
  const [intervalMinutes, setIntervalMinutes] = React.useState('60')
  const [reloadToken, setReloadToken] = React.useState(0)
  const materializable = reportType !== 'flat_list'

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    void (async () => {
      const call = await apiCall<MaterializationState>(`/api/reports/reports/${encodeURIComponent(reportId)}/materialization`)
      if (cancelled) return
      setLoading(false)
      if (!call.ok || !call.result) return
      const next = call.result
      setState(next)
      setTtlMinutes(next.cacheTtlSeconds ? String(Math.round(next.cacheTtlSeconds / 60)) : '')
      setPolicy(next.policy?.refreshPolicy ?? 'off')
      if (next.policy?.intervalMinutes) setIntervalMinutes(String(next.policy.intervalMinutes))
    })()
    return () => {
      cancelled = true
    }
  }, [reportId, reloadToken])

  const saveTtl = React.useCallback(async () => {
    const minutes = ttlMinutes.trim() ? Number(ttlMinutes) : null
    if (minutes !== null && (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440)) {
      flash(t('reports.performance.cacheTtlInvalid', 'Cache duration must be between 1 and 1440 minutes.'), 'error')
      return
    }
    setSaving(true)
    try {
      const payload = { id: reportId, cacheTtlSeconds: minutes === null ? null : Math.round(minutes) * 60 }
      const call = await runMutation({
        operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(reportUpdatedAt), () =>
          apiCall('/api/reports/reports', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })),
        mutationPayload: payload,
        context: { operation: 'update', actionId: 'reports-cache-ttl', reportId },
      })
      if (!call.ok) {
        if (surfaceRecordConflict({ status: call.status, body: call.result }, t)) return
        throw new Error(t('reports.performance.saveFailed', 'Could not save the performance settings.'))
      }
      flash(t('reports.performance.saved', 'Performance settings saved.'), 'success')
      onReportSaved?.()
    } catch (err) {
      flash(err instanceof Error ? err.message : t('reports.performance.saveFailed', 'Could not save the performance settings.'), 'error')
    } finally {
      setSaving(false)
    }
  }, [onReportSaved, reportId, reportUpdatedAt, runMutation, t, ttlMinutes])

  const saveMaterialization = React.useCallback(async () => {
    const interval = Number(intervalMinutes)
    if (policy === 'interval' && (!Number.isFinite(interval) || interval < 15 || interval > 1440)) {
      flash(t('reports.performance.intervalInvalid', 'Refresh interval must be between 15 and 1440 minutes.'), 'error')
      return
    }
    const nextPolicy = policy === 'off'
      ? null
      : policy === 'interval'
        ? { refreshPolicy: 'interval' as const, intervalMinutes: Math.round(interval), parameterSets: state?.policy?.parameterSets }
        : { refreshPolicy: 'on_change' as const, parameterSets: state?.policy?.parameterSets }
    const payload = { policy: nextPolicy }
    setSaving(true)
    try {
      const call = await runMutation({
        // optimistic-lock-exempt: replaces the materialisation rows of the report (idempotent upsert)
        operation: () => apiCall<{ error?: { message?: string } }>(`/api/reports/reports/${encodeURIComponent(reportId)}/materialization`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
        mutationPayload: payload,
        context: { operation: 'update', actionId: 'reports-materialization', reportId },
      })
      if (!call.ok) {
        const message = call.result && typeof call.result === 'object' && 'error' in call.result ? call.result.error?.message : null
        throw new Error(message || t('reports.performance.saveFailed', 'Could not save the performance settings.'))
      }
      flash(t('reports.performance.saved', 'Performance settings saved.'), 'success')
      setReloadToken((value) => value + 1)
    } catch (err) {
      flash(err instanceof Error ? err.message : t('reports.performance.saveFailed', 'Could not save the performance settings.'), 'error')
    } finally {
      setSaving(false)
    }
  }, [intervalMinutes, policy, reportId, runMutation, state?.policy?.parameterSets, t])

  const refreshNow = React.useCallback(async () => {
    setSaving(true)
    try {
      const call = await runMutation({
        // optimistic-lock-exempt: enqueues a background refresh, does not edit the report
        operation: () => apiCall(`/api/reports/reports/${encodeURIComponent(reportId)}/materialization/refresh`, { method: 'POST' }),
        mutationPayload: { reportId },
        context: { operation: 'update', actionId: 'reports-materialization-refresh', reportId },
      })
      if (!call.ok) throw new Error(t('reports.performance.refreshFailed', 'Could not start the refresh.'))
      flash(t('reports.performance.refreshQueued', 'Refresh started.'), 'info')
      setReloadToken((value) => value + 1)
    } catch (err) {
      flash(err instanceof Error ? err.message : t('reports.performance.refreshFailed', 'Could not start the refresh.'), 'error')
    } finally {
      setSaving(false)
    }
  }, [reportId, runMutation, t])

  if (loading) {
    return (
      <div className="flex justify-center py-4">
        <Spinner />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4" data-testid="reports-performance-settings">
      <div className="flex flex-col gap-2">
        <label htmlFor={ttlInputId} className="text-sm font-medium">{t('reports.performance.cacheTtl', 'Result cache (minutes)')}</label>
        <p id={`${ttlInputId}-help`} className="text-xs text-muted-foreground">
          {t('reports.performance.cacheTtlHelp', 'How long a computed result is reused for viewers with the same access. Empty = 5 minutes.')}
        </p>
        <div className="flex items-center gap-2">
          <Input
            id={ttlInputId}
            aria-describedby={`${ttlInputId}-help`}
            type="number"
            min={1}
            max={1440}
            value={ttlMinutes}
            onChange={(event) => setTtlMinutes(event.target.value)}
            disabled={!canEdit || saving}
            className="w-32"
            data-testid="reports-cache-ttl-input"
          />
          <Button type="button" variant="outline" onClick={saveTtl} disabled={!canEdit || saving}>
            {t('reports.performance.save', 'Save')}
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm font-medium">{t('reports.performance.materialize', 'Precompute results')}</span>
        {!materializable ? (
          <p className="text-xs text-muted-foreground">
            {t('reports.performance.materializeUnsupported', 'Only grouped, matrix, summary and chart reports can be precomputed.')}
          </p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              {t('reports.performance.materializeHelp', 'Precomputed results open instantly. They are computed with your access and served to viewers with the same access.')}
            </p>
            <SegmentedControl
              value={policy}
              onValueChange={(value) => setPolicy(value as PolicyChoice)}
              aria-label={t('reports.performance.materialize', 'Precompute results')}
            >
              <SegmentedControlItem value="off" disabled={!canMaterialize}>{t('reports.performance.policy.off', 'Off')}</SegmentedControlItem>
              <SegmentedControlItem value="interval" disabled={!canMaterialize}>{t('reports.performance.policy.interval', 'On a schedule')}</SegmentedControlItem>
              <SegmentedControlItem value="on_change" disabled={!canMaterialize}>{t('reports.performance.policy.onChange', 'When data changes')}</SegmentedControlItem>
            </SegmentedControl>
            {policy === 'interval' ? (
              <label className="flex items-center gap-2 text-sm">
                <span>{t('reports.performance.intervalMinutes', 'Every (minutes)')}</span>
                <Input
                  type="number"
                  min={15}
                  max={1440}
                  value={intervalMinutes}
                  onChange={(event) => setIntervalMinutes(event.target.value)}
                  disabled={!canMaterialize || saving}
                  className="w-28"
                />
              </label>
            ) : null}
            {canMaterialize ? (
              <div className="flex gap-2">
                <Button type="button" variant="outline" onClick={saveMaterialization} disabled={saving} data-testid="reports-materialize-save">
                  {t('reports.performance.save', 'Save')}
                </Button>
                {state?.policy ? (
                  <Button type="button" variant="outline" onClick={refreshNow} disabled={saving}>
                    {t('reports.performance.refreshNow', 'Refresh now')}
                  </Button>
                ) : null}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t('reports.performance.materializeForbidden', 'You need the "Precompute reports" permission to change this.')}
              </p>
            )}
            {state?.entries.length ? (
              <ul className="flex flex-col gap-1 text-xs" data-testid="reports-materialize-entries">
                {state.entries.map((entry) => (
                  <li key={entry.id} className="flex flex-wrap items-center gap-2">
                    <Badge variant={STATUS_VARIANT[entry.status]}>{t(`reports.performance.status.${entry.status}`, entry.status)}</Badge>
                    {Object.keys(entry.params).length ? <span className="font-mono">{JSON.stringify(entry.params)}</span> : null}
                    <span className="text-muted-foreground">
                      {formatTime(entry.asOf)
                        ? t('reports.tiers.asOf', 'As of {time}', { time: formatTime(entry.asOf) ?? '' })
                        : t('reports.performance.neverComputed', 'Not computed yet')}
                    </span>
                    {entry.lastError ? <span className="text-status-error-text">{entry.lastError}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}
