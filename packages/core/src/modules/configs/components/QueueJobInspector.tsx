"use client"

import * as React from 'react'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@open-mercato/ui/primitives/sheet'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { JobInspectorResponse, InspectedJobDto } from '../lib/queue-status.types'

const API_PATH = '/api/configs/queues-status/jobs'

function isJobInspectorResponse(payload: unknown): payload is JobInspectorResponse {
  if (!payload || typeof payload !== 'object') return false
  return Array.isArray((payload as { jobs?: unknown }).jobs)
}

type FetchState = {
  loading: boolean
  error: string | null
  response: JobInspectorResponse | null
}

const LOADING: FetchState = { loading: true, error: null, response: null }

function InspectorJobDetails({ job, crossTenant, expandPayload }: { job: InspectedJobDto; crossTenant: boolean; expandPayload: boolean }) {
  const t = useT()
  const locale = useLocale()
  const formatTimestamp = (value: number | undefined) => (
    value === undefined ? null : formatDisplayDateTime(new Date(value), locale)
  )
  const fields = [
    { key: 'id', label: t('configs.queuesStatus.inspector.fields.id', 'Job id'), value: job.id },
    { key: 'queue', label: t('configs.queuesStatus.inspector.fields.queue', 'Queue'), value: job.queue },
    { key: 'state', label: t('configs.queuesStatus.inspector.fields.state', 'State'), value: job.state ?? '—' },
    { key: 'attempts', label: t('configs.queuesStatus.failed.columns.attempts', 'Attempts'), value: job.attemptsMade },
    { key: 'timestamp', label: t('configs.queuesStatus.inspector.fields.enqueuedAt', 'Enqueued at'), value: formatTimestamp(job.timestamp) },
    { key: 'processedOn', label: t('configs.queuesStatus.inspector.fields.startedAt', 'Started at'), value: formatTimestamp(job.processedOn) },
    { key: 'finishedOn', label: t('configs.queuesStatus.inspector.fields.finishedAt', 'Finished at'), value: formatTimestamp(job.finishedOn) },
  ]

  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-2 gap-3 text-sm">
        {fields.map(({ key, label, value }) => value == null ? null : (
          <div key={key} className="min-w-0">
            <dt className="text-xs uppercase tracking-wide text-muted-foreground">{label}</dt>
            <dd className="break-all">{value}</dd>
          </div>
        ))}
        {job.failedReason ? (
          <div className="col-span-full min-w-0">
            <dt className="text-xs uppercase tracking-wide text-muted-foreground">
              {t('configs.queuesStatus.inspector.fields.failedReason', 'Failure reason (redacted)')}
            </dt>
            <dd className="break-words font-mono text-xs">{job.failedReason}</dd>
          </div>
        ) : null}
        <div className="col-span-full min-w-0">
          <dt className="text-xs uppercase tracking-wide text-muted-foreground">
            {t('configs.queuesStatus.inspector.fields.tenant', 'Tenant')}
          </dt>
          <dd className="flex flex-wrap items-center gap-2">
            <span className="break-all">{job.tenantId ?? t('configs.queuesStatus.inspector.unknownTenant', 'unknown')}</span>
            {crossTenant ? (
              <StatusBadge variant="warning">
                {t('configs.queuesStatus.inspector.crossTenantBadge', 'Cross-tenant view')}
              </StatusBadge>
            ) : null}
          </dd>
        </div>
      </dl>
      <details className="text-sm" open={expandPayload || undefined}>
        <summary className="cursor-pointer font-semibold">
          {t('configs.queuesStatus.inspector.payload', 'Payload (redacted)')}
        </summary>
        <pre className="mt-1 max-h-96 overflow-auto rounded border bg-muted p-3 text-xs">
          {JSON.stringify(job.data, null, 2)}
        </pre>
      </details>
    </div>
  )
}

/**
 * Tier 2 (#3105) — rendered ONLY when the caller (QueueStatusPanel) has already
 * confirmed the session holds `configs.queues_status.inspect_payloads`. That is
 * advisory, not the enforcement boundary: the API route re-checks the feature
 * server-side via `requireFeatures`, so a stale/forged client state cannot grant
 * payload access by itself.
 */
export function QueueJobInspector({
  queue,
  jobId,
  jobType,
  onClose,
  returnFocusRef,
}: {
  queue: string
  jobId?: string
  jobType?: string
  onClose: () => void
  /** The element that opened the inspector; focus returns to it when the sheet closes (Escape, overlay, X). */
  returnFocusRef?: React.RefObject<HTMLElement | null>
}) {
  const t = useT()
  const limitId = React.useId()
  const [state, setState] = React.useState(LOADING)
  const [request, setRequest] = React.useState({ limit: 20 })
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const jobs = state.response?.jobs ?? []
  const job = jobs.find((entry) => entry.id === selectedId) ?? jobs[0]

  React.useEffect(() => {
    const controller = new AbortController()
    setState(LOADING)
    const params = new URLSearchParams({ queue })
    if (jobId) params.set('id', jobId)
    else {
      params.set('limit', String(request.limit))
      if (jobType) params.set('type', jobType)
    }
    readApiResultOrThrow<unknown>(`${API_PATH}?${params.toString()}`, { signal: controller.signal }, {
      errorMessage: t('configs.queuesStatus.inspector.error', 'Failed to load job'),
    })
      .then((payload) => {
        if (controller.signal.aborted) return
        if (!isJobInspectorResponse(payload)) {
          setState({ loading: false, error: t('configs.queuesStatus.inspector.invalidResponse', 'Unexpected response'), response: null })
          return
        }
        setState({ loading: false, error: null, response: payload })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        const message = error instanceof Error && error.message ? error.message : t('configs.queuesStatus.inspector.error', 'Failed to load job')
        setState({ loading: false, error: message, response: null })
      })
    return () => controller.abort()
  }, [queue, jobId, jobType, request, t])

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose() }}>
      <SheetContent
        side="right"
        className="w-full max-w-xl space-y-4 overflow-y-auto"
        onCloseAutoFocus={(event) => {
          // The sheet is opened programmatically (no Radix trigger), so Radix has nowhere to
          // restore focus to and it would be lost to <body>.
          const opener = returnFocusRef?.current
          if (opener && opener.isConnected) {
            event.preventDefault()
            opener.focus()
          }
        }}
      >
        <SheetHeader>
          <SheetTitle>{t('configs.queuesStatus.inspector.title', 'Job Inspector')}</SheetTitle>
          <SheetDescription>
            {t('configs.queuesStatus.inspector.notice', 'Job payloads may contain sensitive data. Every access here is audited.')}
          </SheetDescription>
        </SheetHeader>

        {!jobId ? (
          <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
            event.preventDefault()
            const form = new FormData(event.currentTarget)
            setRequest({ limit: Number(form.get('limit')) })
          }}>
            <div className="space-y-1">
              <label htmlFor={limitId} className="text-sm font-medium">
                {t('configs.queuesStatus.inspector.limit', 'Number of jobs')}
              </label>
              <Input id={limitId} name="limit" type="number" min={1} max={100} defaultValue={request.limit} required className="w-24" />
            </div>
            <Button type="submit" variant="outline" disabled={state.loading}>
              {t('configs.queuesStatus.refresh', 'Refresh')}
            </Button>
          </form>
        ) : null}

        {state.loading ? (
          <LoadingMessage label={t('configs.queuesStatus.inspector.loading', 'Loading job…')} />
        ) : state.error ? (
          <ErrorMessage label={state.error} />
        ) : (
          <div className="space-y-4">
            {!state.response?.crossTenant ? (
              <p className="text-xs text-muted-foreground">
                {t('configs.queuesStatus.inspector.ownTenantNotice', "Showing only your tenant's jobs.")}
              </p>
            ) : null}
            {!jobId && jobs.length > 0 ? (
              <ul aria-label={t('configs.queuesStatus.inspector.recentJobs', 'Recent jobs')} className="max-h-48 space-y-1 overflow-y-auto rounded-md border p-2">
                {jobs.map((entry) => (
                  <li key={entry.id}>
                    <Button type="button" variant={entry.id === job?.id ? 'secondary' : 'ghost'}
                      className="h-auto w-full flex-wrap justify-start whitespace-normal text-left"
                      aria-pressed={entry.id === job?.id} onClick={() => setSelectedId(entry.id)}>
                      <span className="break-all font-mono text-xs">{entry.id}</span>
                      {entry.state ? <span className="text-xs text-muted-foreground">{entry.state}</span> : null}
                      {state.response?.crossTenant ? (
                        <span className="break-all text-xs text-muted-foreground">
                          {entry.tenantId ?? t('configs.queuesStatus.inspector.unknownTenant', 'unknown')}
                        </span>
                      ) : null}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
            {job ? (
              <InspectorJobDetails key={job.id} job={job} crossTenant={state.response?.crossTenant === true} expandPayload={Boolean(jobId)} />
            ) : jobId ? (
              <ErrorMessage label={t('configs.queuesStatus.inspector.notFound', 'Job not found, or it belongs to another tenant.')} />
            ) : (
              <p className="text-sm text-muted-foreground">{t('configs.queuesStatus.inspector.noRecentJobs', 'No recent jobs are visible for this queue.')}</p>
            )}
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}

export default QueueJobInspector
