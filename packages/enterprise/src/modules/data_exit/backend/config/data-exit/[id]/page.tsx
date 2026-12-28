'use client'

import * as React from 'react'
import Link from 'next/link'
import { Lock } from 'lucide-react'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { LoadingMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { Button } from '@open-mercato/ui/primitives/button'
import { Progress } from '@open-mercato/ui/primitives/progress'
import { DataExitLoadError } from '../../../../components/LoadError'
import { DataExitStatusBadge } from '../../../../components/DataExitStatusBadge'
import { ErasureCertificateView } from '../../../../components/ErasureCertificateView'
import {
  ACTIVE_STATUSES,
  formatBytes,
  formatDateTime,
  formatNumber,
  isCancellable,
  isErasureRun,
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
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const runId = params?.id ?? ''
  const [detail, setDetail] = React.useState<DataExitRunDetail | null>(null)
  const [options, setOptions] = React.useState<DataExitOptions | null>(null)
  const [error, setError] = React.useState<'notFound' | 'load' | null>(null)
  const requestId = React.useRef(0)

  const load = React.useCallback(async () => {
    const id = ++requestId.current
    if (!runId) {
      setError('notFound')
      return
    }
    try {
      const call = await apiCall<DataExitRunDetail>(`/api/data_exit/runs/${encodeURIComponent(runId)}`, undefined, { fallback: null })
      if (id !== requestId.current) return
      if (call.ok && call.result) {
        setDetail(call.result)
        setError(null)
      } else if (call.status === 404) {
        setDetail(null)
        setError('notFound')
      } else {
        setError('load')
      }
    } catch {
      if (id === requestId.current) setError('load')
    }
  }, [runId])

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

  useAppEvent(
    'data_exit.subject_erasure.*',
    (event) => {
      const payload = event.payload as { runId?: string } | undefined
      if (!payload?.runId || payload.runId === runId) void load()
    },
    [load, runId],
  )

  const { cancelRun, resumeRun, ConfirmDialogElement } = useRunActions('data-exit-run-detail', load)

  if (error === 'notFound') {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('data_exit.errors.not_found', 'The data exit was not found.')}
            backHref="/backend/config/data-exit"
            backLabel={t('data_exit.detail.back', 'Back to data exits')}
          />
        </PageBody>
      </Page>
    )
  }
  if (error === 'load') {
    return (
      <Page>
        <PageBody>
          <DataExitLoadError
            label={t('data_exit.detail.loadError', 'Could not load the data exit.')}
            onRetry={() => void load()}
          />
        </PageBody>
      </Page>
    )
  }
  if (!detail) return <Page><PageBody><LoadingMessage label={t('data_exit.detail.loading', 'Loading data exit…')} /></PageBody></Page>

  const { run, items, parts } = detail
  const erasure = isErasureRun(run)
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
              <h1 className="text-2xl font-semibold">
                {run.kind === 'subject_delete'
                  ? t('data_exit.detail.erasureDeleteHeading', 'GDPR subject permanent deletion: {scope}', { scope: organizationName })
                  : run.kind === 'subject_anonymize'
                    ? t('data_exit.detail.erasureAnonymizeHeading', 'GDPR subject anonymization: {scope}', { scope: organizationName })
                    : run.kind === 'subject'
                      ? t('data_exit.detail.subjectHeading', 'GDPR subject export: {scope}', { scope: organizationName })
                      : run.profile === 'gdpr_return'
                        ? t('data_exit.detail.gdprReturnHeading', 'GDPR tenant return: {scope}', { scope: organizationName })
                        : t('data_exit.detail.heading', 'Data exit: {scope}', { scope: organizationName })}
              </h1>
              <div className="flex items-center gap-2">
                <DataExitStatusBadge status={run.status} abandoned={run.abandoned} cancelRequested={run.cancelRequested} />
                {run.profile === 'gdpr_return' ? (
                  <Badge variant="outline" data-testid="data-exit-profile-badge">
                    {t('data_exit.profile.gdpr_return', 'GDPR tenant return')}
                  </Badge>
                ) : null}
                {run.archiveEncrypted ? (
                  <Badge variant="outline" className="gap-1" data-testid="data-exit-archive-encrypted-badge">
                    <Lock className="size-3" aria-hidden="true" />
                    {t('data_exit.archivePassword.badge', 'AES-256 password-protected')}
                  </Badge>
                ) : null}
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

          {!erasure && run.mode === 'plain' ? (
            <Alert status="warning">
              <AlertDescription>
                {t('data_exit.detail.plainNotice', 'These archives contain decrypted personal data. Store downloads securely.')}
              </AlertDescription>
            </Alert>
          ) : null}

          {erasure ? (
            <ErasureCertificateView
              run={run}
              erasureReport={detail.erasureReport}
              interimSummary={detail.interimErasureSummary}
              options={options}
              onRefresh={load}
            />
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
              {!erasure && run.kind !== 'subject' ? (
                <Fact label={t('data_exit.form.profile', 'Export profile')}>
                  {run.profile === 'gdpr_return'
                    ? t('data_exit.profile.gdpr_return', 'GDPR tenant return')
                    : t('data_exit.profile.standard', 'Standard export')}
                </Fact>
              ) : null}
              <Fact label={t('data_exit.list.columns.mode', 'Encrypted data')}>
                {run.mode === 'plain' ? t('data_exit.mode.plain', 'Decrypted (plain)') : t('data_exit.mode.encrypted', 'Kept encrypted')}
              </Fact>
              <Fact label={t('data_exit.detail.archiveProtection', 'Archive protection')}>
                {run.archiveEncrypted
                  ? t('data_exit.archivePassword.protectedValue', 'Password-protected ZIP (AES-256)')
                  : t('data_exit.archivePassword.unprotectedValue', 'Standard ZIP')}
              </Fact>
              <Fact label={t('data_exit.list.columns.files', 'Files')}>
                {run.includeFiles ? t('data_exit.common.yes', 'Yes') : t('data_exit.common.no', 'No')}
              </Fact>
              <Fact label={t('data_exit.list.columns.partSize', 'Max part size')}>{formatBytes(run.partSizeBytes)}</Fact>
              <Fact label={t('data_exit.detail.modules', 'Modules')}>
                {run.moduleIds?.length ? run.moduleIds.join(', ') : t('data_exit.form.modulesAll', 'All modules')}
              </Fact>
              <Fact label={t('data_exit.detail.scheduledFor', 'Scheduled for')}>{formatDateTime(run.scheduledFor, locale, dateLocaleSettings)}</Fact>
              <Fact label={t('data_exit.detail.startedAt', 'Started')}>{formatDateTime(run.startedAt, locale, dateLocaleSettings)}</Fact>
              <Fact label={t('data_exit.detail.finishedAt', 'Finished')}>{formatDateTime(run.finishedAt, locale, dateLocaleSettings)}</Fact>
              <Fact label={t('data_exit.detail.expiresAt', 'Archives deleted')}>{formatDateTime(run.retentionExpiresAt, locale, dateLocaleSettings)}</Fact>
              {run.kind === 'subject' && run.subjectSummary ? (
                <>
                  <Fact label={t('data_exit.detail.subjects', 'Data subjects')}>
                    {run.subjectSummary.maskedLabels.length > 0
                      ? run.subjectSummary.maskedLabels.join('; ')
                      : formatNumber(run.subjectSummary.count)}
                  </Fact>
                  <Fact label={t('data_exit.detail.identifierKinds', 'Identifier kinds')}>
                    {run.subjectSummary.identifierKinds.length > 0
                      ? run.subjectSummary.identifierKinds.join(', ')
                      : '—'}
                  </Fact>
                </>
              ) : null}
            </dl>
            {detail.failedFiles > 0 ? (
              <p className="mt-4 text-sm text-muted-foreground">
                {t('data_exit.detail.failedFiles', '{count} file(s) could not be read; they are listed in the manifest.', {
                  count: formatNumber(detail.failedFiles),
                })}
              </p>
            ) : null}
            {run.gdprReturnSummary ? (
              <div className="mt-4 flex flex-col gap-2" data-testid="data-exit-gdpr-return-summary">
                <p className="text-sm text-muted-foreground">
                  {t(
                    'data_exit.detail.gdprSummary',
                    'GDPR tenant return summary: {covered} covered module(s) · {exemptions} policy exemption(s) · {externalOk} external object(s) exported · {unresolved} unresolved source(s)',
                    {
                      covered: formatNumber(run.gdprReturnSummary.coveredModules),
                      exemptions: formatNumber(run.gdprReturnSummary.policyExemptionsCount),
                      externalOk: formatNumber(run.gdprReturnSummary.externalObjectsOk),
                      unresolved: formatNumber(run.gdprReturnSummary.unresolvedCount),
                    },
                  )}
                </p>
                {run.gdprReturnSummary.unresolvedSources.length > 0 ? (
                  <Alert status="warning" data-testid="data-exit-gdpr-unresolved">
                    <AlertDescription>
                      <div className="flex flex-col gap-1">
                        <span>
                          {t(
                            'data_exit.detail.gdprUnresolvedTitle',
                            'This GDPR tenant return is incomplete because required projections or external sources were unavailable:',
                          )}
                        </span>
                        <ul className="list-disc pl-5 text-xs">
                          {run.gdprReturnSummary.unresolvedSources.slice(0, 15).map((entry) => (
                            <li key={`${entry.kind}:${entry.moduleId}:${entry.target}:${entry.reason}`}>
                              {entry.moduleId} · {entry.target} ({entry.reason})
                            </li>
                          ))}
                          {run.gdprReturnSummary.unresolvedSources.length > 15 ? (
                            <li>
                              {t('data_exit.form.dryRun.gdprUnresolvedMore', '+ {count} more unresolved source(s)', {
                                count: formatNumber(run.gdprReturnSummary.unresolvedSources.length - 15),
                              })}
                            </li>
                          ) : null}
                        </ul>
                      </div>
                    </AlertDescription>
                  </Alert>
                ) : null}
              </div>
            ) : null}
          </section>

          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold">{t('data_exit.detail.itemsTitle', 'Progress per module')}</h2>
            <div className="overflow-x-auto rounded-md border border-border">
              <Table data-testid="data-exit-items">
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('data_exit.form.dryRun.module', 'Module')}</TableHead>
                    <TableHead>{t('data_exit.form.dryRun.source', 'Source')}</TableHead>
                    <TableHead>{t('data_exit.list.columns.status', 'Status')}</TableHead>
                    <TableHead>{t('data_exit.list.columns.progress', 'Progress')}</TableHead>
                    <TableHead className="text-right">{t('data_exit.form.dryRun.records', 'Records')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="py-6 text-center text-muted-foreground">
                        {t('data_exit.detail.itemsEmpty', 'Modules appear when the data exit starts.')}
                      </TableCell>
                    </TableRow>
                  ) : (
                    items.map((item) => {
                      const itemPercent =
                        item.status === 'done' ? 100 : item.recordsEstimated ? Math.min(99, Math.floor((item.recordsDone / item.recordsEstimated) * 100)) : null
                      return (
                        <TableRow key={item.id}>
                          <TableCell>{item.moduleId}</TableCell>
                          <TableCell className="text-muted-foreground">{item.strategyId}</TableCell>
                          <TableCell>
                            <span className="flex items-center gap-2">
                              <DataExitStatusBadge status={item.status === 'done' ? 'completed' : item.status} />
                              {item.restarted ? <span className="text-xs text-muted-foreground">{t('data_exit.detail.resumed', 'resumed')}</span> : null}
                            </span>
                          </TableCell>
                          <TableCell className="min-w-32">{itemPercent !== null ? <Progress value={itemPercent} size="sm" /> : null}</TableCell>
                          <TableCell className="text-right tabular-nums">{formatNumber(item.recordsDone)}</TableCell>
                        </TableRow>
                      )
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </section>

          {!erasure ? (
          <section id="parts" className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold">{t('data_exit.detail.partsTitle', 'Archive parts')}</h2>
            <div className="overflow-x-auto rounded-md border border-border">
              <Table data-testid="data-exit-parts">
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('data_exit.detail.part', 'Part')}</TableHead>
                    <TableHead className="text-right">{t('data_exit.form.dryRun.size', 'Size')}</TableHead>
                    <TableHead>SHA-256</TableHead>
                    <TableHead>{t('data_exit.detail.sealedAt', 'Sealed')}</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {parts.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="py-6 text-center text-muted-foreground">
                        {t('data_exit.detail.partsEmpty', 'No archive parts yet.')}
                      </TableCell>
                    </TableRow>
                  ) : (
                    parts.map((part) => (
                      <TableRow key={part.seq}>
                        <TableCell>
                          {String(part.seq).padStart(4, '0')}
                          {part.oversize ? <span className="ml-2 text-xs text-muted-foreground">{t('data_exit.detail.oversize', 'oversize file')}</span> : null}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{formatBytes(part.sizeBytes)}</TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground" title={part.sha256}>
                          {part.sha256.slice(0, 16)}…
                        </TableCell>
                        <TableCell>{formatDateTime(part.sealedAt, locale, dateLocaleSettings)}</TableCell>
                        <TableCell className="text-right">
                          {part.available && canDownload ? (
                            <Button asChild size="sm" variant="outline">
                              <a href={partDownloadHref(run.id, part.seq)} download data-testid={`data-exit-download-${part.seq}`}>
                                {t('data_exit.actions.downloadPart', 'Download')}
                              </a>
                            </Button>
                          ) : !part.available ? (
                            <span className="text-xs text-muted-foreground">{t('data_exit.status.expired', 'Expired')}</span>
                          ) : null}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </section>
          ) : null}
        </div>
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}
