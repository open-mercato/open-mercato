'use client'

import * as React from 'react'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Progress } from '@open-mercato/ui/primitives/progress'
import { DataExitStatusBadge } from '../../../../components/DataExitStatusBadge'
import {
  ACTIVE_STATUSES,
  formatBytes,
  formatDateTime,
  formatNumber,
  isCancellable,
  partDownloadHref,
  runProgressPercent,
} from '../../../../components/format'
import type { DataExitOptions, DataExitRunDetail, DataExitRunRow } from '../../../../components/types'
import { useRunActions } from '../../../../components/useRunActions'

const POLL_MS = 5000

function etaSeconds(run: DataExitRunRow, now: number): number | null {
  const estimated = run.estimate?.totals.records ?? 0
  if (run.status !== 'running' || !run.startedAt || !estimated || run.totals.records <= 0) return null
  const elapsed = (now - new Date(run.startedAt).getTime()) / 1000
  const remaining = Math.max(0, estimated - run.totals.records)
  return Math.round((elapsed / run.totals.records) * remaining)
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  )
}

export default function DataExitRunPage({ params }: { params?: { id?: string } }) {
  const t = useT()
  const runId = params?.id ?? ''
  const [detail, setDetail] = React.useState<DataExitRunDetail | null>(null)
  const [options, setOptions] = React.useState<DataExitOptions | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  const load = React.useCallback(async () => {
    if (!runId) return
    const call = await apiCall<DataExitRunDetail>(`/api/data_exit/runs/${encodeURIComponent(runId)}`, undefined, { fallback: null })
    if (call.ok && call.result) {
      setDetail(call.result)
      setError(null)
    } else {
      setError(t('data_exit.errors.not_found', 'The data exit was not found.'))
    }
  }, [runId, t])

  React.useEffect(() => {
    void load()
  }, [load])

  React.useEffect(() => {
    void apiCall<DataExitOptions>('/api/data_exit/options', undefined, { fallback: null }).then((call) => {
      if (call.ok && call.result) setOptions(call.result)
    })
  }, [])

  const active = detail ? ACTIVE_STATUSES.has(detail.run.status) : false
  React.useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => void load(), POLL_MS)
    return () => window.clearInterval(timer)
  }, [active, load])

  useAppEvent(
    'data_exit.run.*',
    (event) => {
      const payload = event.payload as { runId?: string } | undefined
      if (!payload?.runId || payload.runId === runId) void load()
    },
    [load, runId],
  )

  const { cancelRun, resumeRun, ConfirmDialogElement } = useRunActions('data-exit-run-detail', load)

  if (error) return <Page><PageBody><ErrorMessage label={error} /></PageBody></Page>
  if (!detail) return <Page><PageBody><LoadingMessage label={t('data_exit.detail.loading', 'Loading data exit…')} /></PageBody></Page>

  const { run, items, parts } = detail
  const percent = runProgressPercent(run)
  const eta = etaSeconds(run, Date.now())
  const organizationName = run.organizationId
    ? options?.organizations.find((organization) => organization.id === run.organizationId)?.name ?? run.organizationId
    : t('data_exit.scope.tenant', 'Whole tenant')
  const canDownload = Boolean(options?.capabilities.download)

  return (
    <Page>
      <PageBody>
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex flex-col gap-2">
              <Link href="/backend/config/data-exit" className="text-sm text-muted-foreground hover:underline">
                {t('data_exit.detail.back', 'Back to data exits')}
              </Link>
              <h1 className="text-2xl font-semibold">{t('data_exit.detail.heading', 'Data exit: {scope}', { scope: organizationName })}</h1>
              <div className="flex items-center gap-2">
                <DataExitStatusBadge status={run.status} abandoned={run.abandoned} cancelRequested={run.cancelRequested} />
                {run.errorCode ? <span className="text-sm text-muted-foreground">{t(`data_exit.errorCodes.${run.errorCode}`, run.errorCode)}</span> : null}
              </div>
            </div>
            <div className="flex gap-2">
              {run.resumable ? (
                <Button type="button" onClick={() => void resumeRun(run.id)} data-testid="data-exit-resume">
                  {t('data_exit.actions.resume', 'Resume')}
                </Button>
              ) : null}
              {isCancellable(run) ? (
                <Button type="button" variant="destructive-outline" onClick={() => void cancelRun(run.id)} data-testid="data-exit-cancel">
                  {t('data_exit.actions.cancel', 'Cancel data exit')}
                </Button>
              ) : null}
            </div>
          </div>

          {run.mode === 'plain' ? (
            <Alert status="warning">
              <AlertDescription>
                {t('data_exit.detail.plainNotice', 'These archives contain decrypted personal data. Store downloads securely.')}
              </AlertDescription>
            </Alert>
          ) : null}

          <section className="rounded-lg border border-border p-4">
            <Progress
              value={percent ?? 0}
              showValue={percent !== null}
              label={t('data_exit.detail.overall', 'Overall progress')}
              description={[
                t('data_exit.detail.progressSummary', '{records} records · {files} files · {bytes} · {parts} parts', {
                  records: formatNumber(run.totals.records),
                  files: formatNumber(run.totals.files),
                  bytes: formatBytes(run.totals.bytes),
                  parts: formatNumber(run.totals.parts),
                }),
                eta !== null ? t('data_exit.detail.eta', 'about {eta} left', { eta: formatDuration(eta) }) : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            />
            <dl className="mt-4 grid grid-cols-2 gap-4 md:grid-cols-4">
              <Fact label={t('data_exit.list.columns.mode', 'Encrypted data')}>
                {run.mode === 'plain' ? t('data_exit.mode.plain', 'Decrypted (plain)') : t('data_exit.mode.encrypted', 'Kept encrypted')}
              </Fact>
              <Fact label={t('data_exit.list.columns.files', 'Files')}>
                {run.includeFiles ? t('data_exit.common.yes', 'Yes') : t('data_exit.common.no', 'No')}
              </Fact>
              <Fact label={t('data_exit.list.columns.partSize', 'Max part size')}>{formatBytes(run.partSizeBytes)}</Fact>
              <Fact label={t('data_exit.detail.modules', 'Modules')}>
                {run.moduleIds?.length ? run.moduleIds.join(', ') : t('data_exit.form.modulesAll', 'All modules')}
              </Fact>
              <Fact label={t('data_exit.detail.scheduledFor', 'Scheduled for')}>{formatDateTime(run.scheduledFor)}</Fact>
              <Fact label={t('data_exit.detail.startedAt', 'Started')}>{formatDateTime(run.startedAt)}</Fact>
              <Fact label={t('data_exit.detail.finishedAt', 'Finished')}>{formatDateTime(run.finishedAt)}</Fact>
              <Fact label={t('data_exit.detail.expiresAt', 'Archives deleted')}>{formatDateTime(run.retentionExpiresAt)}</Fact>
            </dl>
            {detail.failedFiles > 0 ? (
              <p className="mt-4 text-sm text-muted-foreground">
                {t('data_exit.detail.failedFiles', '{count} file(s) could not be read; they are listed in the manifest.', {
                  count: formatNumber(detail.failedFiles),
                })}
              </p>
            ) : null}
          </section>

          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold">{t('data_exit.detail.itemsTitle', 'Progress per module')}</h2>
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full text-sm" data-testid="data-exit-items">
                <thead className="bg-muted/50 text-left">
                  <tr>
                    <th className="px-3 py-2 font-medium">{t('data_exit.form.dryRun.module', 'Module')}</th>
                    <th className="px-3 py-2 font-medium">{t('data_exit.form.dryRun.source', 'Source')}</th>
                    <th className="px-3 py-2 font-medium">{t('data_exit.list.columns.status', 'Status')}</th>
                    <th className="px-3 py-2 font-medium">{t('data_exit.list.columns.progress', 'Progress')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('data_exit.form.dryRun.records', 'Records')}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                        {t('data_exit.detail.itemsEmpty', 'Modules appear when the data exit starts.')}
                      </td>
                    </tr>
                  ) : (
                    items.map((item) => {
                      const itemPercent =
                        item.status === 'done' ? 100 : item.recordsEstimated ? Math.min(99, Math.floor((item.recordsDone / item.recordsEstimated) * 100)) : null
                      return (
                        <tr key={item.id} className="border-t border-border">
                          <td className="px-3 py-2">{item.moduleId}</td>
                          <td className="px-3 py-2 text-muted-foreground">{item.strategyId}</td>
                          <td className="px-3 py-2">
                            <span className="flex items-center gap-2">
                              <DataExitStatusBadge status={item.status === 'done' ? 'completed' : item.status} />
                              {item.restarted ? <span className="text-xs text-muted-foreground">{t('data_exit.detail.resumed', 'resumed')}</span> : null}
                            </span>
                          </td>
                          <td className="min-w-32 px-3 py-2">{itemPercent !== null ? <Progress value={itemPercent} size="sm" /> : null}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatNumber(item.recordsDone)}</td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section id="parts" className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold">{t('data_exit.detail.partsTitle', 'Archive parts')}</h2>
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full text-sm" data-testid="data-exit-parts">
                <thead className="bg-muted/50 text-left">
                  <tr>
                    <th className="px-3 py-2 font-medium">{t('data_exit.detail.part', 'Part')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('data_exit.form.dryRun.size', 'Size')}</th>
                    <th className="px-3 py-2 font-medium">SHA-256</th>
                    <th className="px-3 py-2 font-medium">{t('data_exit.detail.sealedAt', 'Sealed')}</th>
                    <th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {parts.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                        {t('data_exit.detail.partsEmpty', 'No archive parts yet.')}
                      </td>
                    </tr>
                  ) : (
                    parts.map((part) => (
                      <tr key={part.seq} className="border-t border-border">
                        <td className="px-3 py-2">
                          {String(part.seq).padStart(4, '0')}
                          {part.oversize ? <span className="ml-2 text-xs text-muted-foreground">{t('data_exit.detail.oversize', 'oversize file')}</span> : null}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">{formatBytes(part.sizeBytes)}</td>
                        <td className="px-3 py-2 font-mono text-xs text-muted-foreground" title={part.sha256}>
                          {part.sha256.slice(0, 16)}…
                        </td>
                        <td className="px-3 py-2">{formatDateTime(part.sealedAt)}</td>
                        <td className="px-3 py-2 text-right">
                          {part.available && canDownload ? (
                            <Button asChild size="sm" variant="outline">
                              <a href={partDownloadHref(run.id, part.seq)} download data-testid={`data-exit-download-${part.seq}`}>
                                {t('data_exit.actions.downloadPart', 'Download')}
                              </a>
                            </Button>
                          ) : !part.available ? (
                            <span className="text-xs text-muted-foreground">{t('data_exit.status.expired', 'Expired')}</span>
                          ) : null}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}
