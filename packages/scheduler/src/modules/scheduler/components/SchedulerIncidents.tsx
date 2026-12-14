'use client'

import * as React from 'react'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDateTime } from '@open-mercato/shared/lib/time'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import type { z } from 'zod'
import type { occurrenceIncidentResolutionSchema } from '../data/validators.js'

type Resolution = z.infer<typeof occurrenceIncidentResolutionSchema>['outcome']
type Incident = {
  id: string
  scheduleId: string
  queueJobId: string
  updatedAt: string
  scheduledAt: string
  deliveryState: 'pending' | 'accepted' | 'superseded' | 'failed'
  reason: string | null
  attempts: number
}

const pageSize = 10
const incidentsUrl = '/api/scheduler/incidents'

export function SchedulerIncidents() {
  const t = useT()
  const [page, setPage] = React.useState(1)
  const [reload, setReload] = React.useState(0)
  const [result, setResult] = React.useState<{ items: Incident[]; total: number } | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState(false)
  const [resolveError, setResolveError] = React.useState(false)
  const [resolving, setResolving] = React.useState(false)
  const resolutionBusy = React.useRef(false)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'scheduler.incidents' })

  React.useEffect(() => {
    const request = new AbortController()
    setLoading(true)
    setLoadError(false)
    void readApiResultOrThrow<{ items: Incident[]; total: number }>(
      `${incidentsUrl}?page=${page}&pageSize=${pageSize}`,
      { signal: request.signal },
    ).then((payload) => {
      if (!request.signal.aborted) setResult(payload)
    }).catch(() => {
      if (!request.signal.aborted) {
        setResult(null)
        setLoadError(true)
      }
    }).finally(() => {
      if (!request.signal.aborted) setLoading(false)
    })
    return () => request.abort()
  }, [page, reload])

  const outcomes: Record<Resolution, string> = {
    confirmed_completed: t('scheduler.incidents.outcome_completed', 'Confirmed completion'),
    confirmed_no_effect: t('scheduler.incidents.outcome_no_effect', 'Confirmed no effect'),
    unconfirmed: t('scheduler.incidents.outcome_unconfirmed', 'Outcome remains uncertain'),
  }
  const deliveryStates: Record<Incident['deliveryState'], string> = {
    pending: t('scheduler.incidents.delivery_pending', 'Pending'),
    accepted: t('scheduler.incidents.delivery_accepted', 'Accepted'),
    superseded: t('scheduler.incidents.delivery_superseded', 'Superseded'),
    failed: t('scheduler.incidents.delivery_failed', 'Failed'),
  }

  async function resolve(incident: Incident, outcome: Resolution) {
    if (resolutionBusy.current) return
    resolutionBusy.current = true
    try {
      if (!await confirm({
        title: t('scheduler.incidents.confirm_title', 'Record incident resolution'),
        description: t('scheduler.incidents.confirm_description', 'Record “{outcome}” after reconciling this occurrence. To run the schedule again, use the separate manual trigger.', { outcome: outcomes[outcome] }),
        confirmText: t('scheduler.incidents.confirm_action', 'Resolve incident'),
      })) return

      setResolving(true)
      setResolveError(false)
      const mutationPayload = { id: incident.id, outcome }
      await runMutation({
        context: { recordId: incident.id, entityId: 'scheduler:scheduled_job_occurrence', retryLastMutation },
        mutationPayload,
        operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(incident.updatedAt), () =>
          apiCallOrThrow(incidentsUrl, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(mutationPayload),
          }),
        ),
        onSuccess: () => {
          setPage(1)
          setReload((value) => value + 1)
        },
      })
    } catch (error) {
      if (surfaceRecordConflict(error, t, { onRefresh: () => setReload((value) => value + 1) })) return
      setResolveError(true)
    } finally {
      setResolving(false)
      resolutionBusy.current = false
    }
  }

  return (
    <div className="mt-3 space-y-3">
      {ConfirmDialogElement}
      <p className="text-sm text-muted-foreground">
        {t('scheduler.incidents.scope', 'Shows system incidents and incidents in your current tenant and organization.')}
      </p>
      {loading && <LoadingMessage label={t('scheduler.incidents.loading', 'Loading incidents…')} />}
      {loadError && (
        <div className="space-y-2">
          <ErrorMessage label={t('scheduler.incidents.load_failed', 'Unable to load scheduler incidents')} />
          <Button type="button" variant="outline" size="sm" onClick={() => setReload((value) => value + 1)}>
            {t('scheduler.incidents.retry', 'Retry')}
          </Button>
        </div>
      )}
      {resolveError && <ErrorMessage label={t('scheduler.incidents.resolve_failed', 'Unable to record the incident resolution')} />}
      {!loading && result?.items.length === 0 && (
        <p className="text-sm text-muted-foreground">{t('scheduler.incidents.empty', 'No open incidents in this scope.')}</p>
      )}
      {!loading && result && result.items.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border">
          {result.items.map((row) => {
            const reason = row.reason === 'publish_attempts_exhausted'
              ? t('scheduler.incidents.exhausted', 'Publish attempts exhausted')
              : row.reason === 'publish_confirmation_unknown'
                ? t('scheduler.incidents.publication_unknown', 'Queue acceptance could not be confirmed')
                : row.reason === 'worker_claim_stale'
                  ? t('scheduler.incidents.stale', 'Worker claim expired')
                  : t('scheduler.incidents.unknown', 'Unknown outcome')
            return (
              <li key={row.id} className="flex items-start justify-between gap-3 p-3">
                <div className="min-w-0 space-y-1">
                  <p className="text-sm font-medium">{reason}</p>
                  <p className="break-all text-xs text-muted-foreground">
                    {t('scheduler.incidents.occurrence_id', 'Occurrence {id}', { id: row.id })}
                  </p>
                  <p className="break-all text-xs text-muted-foreground">
                    {t('scheduler.incidents.delivery', '{state} · {attempts} publish attempts · Queue job {job}', { state: deliveryStates[row.deliveryState], attempts: row.attempts, job: row.queueJobId })}
                  </p>
                  <p className="text-xs text-muted-foreground">{formatDateTime(row.scheduledAt) ?? row.scheduledAt}</p>
                  <Link href={`/backend/config/scheduled-jobs/${row.scheduleId}`} className="text-sm underline hover:text-primary">
                    {t('scheduler.incidents.open_schedule', 'Open scheduled job')}
                  </Link>
                </div>
                <RowActions items={Object.entries(outcomes).map(([outcome, label]) => ({
                  id: outcome,
                  label,
                  disabled: resolving,
                  onSelect: () => void resolve(row, outcome as Resolution),
                }))} />
              </li>
            )
          })}
        </ul>
      )}
      {!loading && result && (page > 1 || page * pageSize < result.total) && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" disabled={page === 1 || resolving} onClick={() => setPage((value) => value - 1)}>
            {t('scheduler.incidents.previous', 'Previous')}
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={page * pageSize >= result.total || resolving} onClick={() => setPage((value) => value + 1)}>
            {t('scheduler.incidents.next', 'Next')}
          </Button>
        </div>
      )}
    </div>
  )
}
