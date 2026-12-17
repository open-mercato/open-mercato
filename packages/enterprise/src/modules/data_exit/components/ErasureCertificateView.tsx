'use client'

import * as React from 'react'
import { AlertTriangle, CheckCircle2, Download, RefreshCw, ShieldCheck, XCircle } from 'lucide-react'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@open-mercato/ui/primitives/table'
import { certificateDownloadHref, formatDateTime, formatNumber, statusVariant } from './format'
import { SubjectErasureConfirmDialog } from './SubjectErasureConfirmDialog'
import { SubjectErasurePreviewPanel } from './SubjectErasurePreviewPanel'
import type {
  DataExitErasureReportPayload,
  DataExitOptions,
  DataExitRunRow,
  InterimErasureSummaryPayload,
  SubjectErasurePreviewResponse,
} from './types'

export type ErasureCertificateViewProps = {
  run: DataExitRunRow
  erasureReport?: DataExitErasureReportPayload | null
  interimSummary?: InterimErasureSummaryPayload | null
  options: DataExitOptions | null
  onRefresh: () => Promise<void> | void
}

export function ErasureCertificateView({
  run,
  erasureReport,
  interimSummary,
  options,
  onRefresh,
}: ErasureCertificateViewProps) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: `data-exit-erasure-certificate:${run.id}`,
  })
  const [approvalPreview, setApprovalPreview] = React.useState<SubjectErasurePreviewResponse | null>(null)
  const [loadingApprovalPreview, setLoadingApprovalPreview] = React.useState(false)
  const [confirmApproveOpen, setConfirmApproveOpen] = React.useState(false)
  const [submittingAction, setSubmittingAction] = React.useState(false)
  const [actionError, setActionError] = React.useState<string | null>(null)

  const isRequester = Boolean(
    options?.currentUserId && run.requestedByUserId && options.currentUserId === run.requestedByUserId,
  )
  const canApprove = Boolean(options?.capabilities.subjectErasureApprove) && !isRequester

  const handleLoadApprovalPreview = React.useCallback(async () => {
    setLoadingApprovalPreview(true)
    setActionError(null)
    try {
      const call = await apiCall<SubjectErasurePreviewResponse>(
        `/api/data_exit/runs/${encodeURIComponent(run.id)}/approval-preview`,
        { method: 'POST' },
        { fallback: null },
      )
      if (call.ok && call.result) {
        setApprovalPreview(call.result)
      } else {
        setActionError(
          t('data_exit.erasure.approval.previewFailed', 'Could not compute a fresh impact preview for approval.'),
        )
      }
    } finally {
      setLoadingApprovalPreview(false)
    }
  }, [run.id, t])

  const runAction = React.useCallback(
    async (
      action: 'approve' | 'reject' | 'retry',
      failureMessage: string,
      successMessage: string,
      body?: Record<string, string>,
    ) => {
      setSubmittingAction(true)
      setActionError(null)
      try {
        await runMutation({
          context: { retryLastMutation },
          mutationPayload: { id: run.id, runId: run.id, kind: run.kind, action },
          headerMode: 'request-local',
          operation: (requestHeaders) => {
            const headers = new Headers(requestHeaders)
            if (body) headers.set('content-type', 'application/json')
            return apiCallOrThrow(
              `/api/data_exit/runs/${encodeURIComponent(run.id)}/${action}`,
              { method: 'POST', headers, ...(body ? { body: JSON.stringify(body) } : {}) },
              { errorMessage: failureMessage, inheritScopedHeaders: false },
            )
          },
          onSuccess: async () => {
            setActionError(null)
            if (action === 'approve') setConfirmApproveOpen(false)
            flash(successMessage, 'success')
            await onRefresh()
          },
        })
      } catch (error) {
        setActionError(error instanceof Error && error.message ? error.message : failureMessage)
      } finally {
        setSubmittingAction(false)
      }
    },
    [onRefresh, retryLastMutation, run.id, run.kind, runMutation],
  )

  const handleApprove = async (confirmationText: string) => {
    if (!approvalPreview) return
    await runAction(
      'approve',
      t('data_exit.erasure.approval.approveFailed', 'Could not approve the erasure request.'),
      t('data_exit.erasure.approval.approvedFlash', 'Erasure approved and queued for execution.'),
      { freshPlanHash: approvalPreview.planHash, confirmationText },
    )
  }

  const handleReject = () =>
    runAction(
      'reject',
      t('data_exit.erasure.approval.rejectFailed', 'Could not reject the erasure request.'),
      t('data_exit.erasure.approval.rejectedFlash', 'Erasure request rejected and cancelled.'),
      { reasonCode: 'other' },
    )

  const handleRetry = () =>
    runAction(
      'retry',
      t('data_exit.erasure.retryFailed', 'Could not queue retry for incomplete drivers.'),
      t('data_exit.erasure.retryQueued', 'Incomplete erasure drivers queued for retry.'),
    )

  return (
    <div className="space-y-4">
      {actionError ? (
        <Alert status="error">
          <AlertDescription>{actionError}</AlertDescription>
        </Alert>
      ) : null}

      {run.status === 'pending_approval' ? (
        <section className="rounded-lg border border-border bg-card p-5 space-y-4" data-testid="erasure-approval-bar">
          <Alert status="information">
            <AlertTitle>{t('data_exit.erasure.approval.title', 'Awaiting two-person approval')}</AlertTitle>
            <AlertDescription>
              {isRequester
                ? t(
                    'data_exit.erasure.approval.selfNotice',
                    'Another administrator with matching permissions must preview fresh impact and approve before {deadline}.',
                    { deadline: formatDateTime(run.approvalExpiresAt ?? null, locale, dateLocaleSettings) },
                  )
                : t(
                    'data_exit.erasure.approval.deadlineNotice',
                    'Preview fresh impact and approve or reject this erasure request before {deadline}.',
                    { deadline: formatDateTime(run.approvalExpiresAt ?? null, locale, dateLocaleSettings) },
                  )}
            </AlertDescription>
          </Alert>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleLoadApprovalPreview()}
              disabled={!canApprove || loadingApprovalPreview || submittingAction}
              data-testid="erasure-approval-preview-button"
            >
              {loadingApprovalPreview ? <Spinner className="mr-2 size-4" /> : null}
              {t('data_exit.erasure.approval.previewButton', 'Preview fresh impact')}
            </Button>
            <Button
              type="button"
              variant="destructive-solid"
              onClick={() => setConfirmApproveOpen(true)}
              disabled={!canApprove || !approvalPreview?.canApply || submittingAction}
              data-testid="erasure-approve-button"
            >
              <CheckCircle2 className="mr-1.5 size-4" aria-hidden="true" />
              {t('data_exit.erasure.confirm.approveButton', 'Approve & execute')}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleReject()}
              disabled={!canApprove || submittingAction}
              data-testid="erasure-reject-button"
            >
              <XCircle className="mr-1.5 size-4" aria-hidden="true" />
              {t('data_exit.erasure.approval.rejectButton', 'Reject')}
            </Button>
          </div>

          {approvalPreview ? <SubjectErasurePreviewPanel preview={approvalPreview} /> : null}

          {approvalPreview ? (
            <SubjectErasureConfirmDialog
              open={confirmApproveOpen}
              onOpenChange={setConfirmApproveOpen}
              preview={approvalPreview}
              maskedLabels={[]}
              isApprovalAction
              submitting={submittingAction}
              onConfirm={handleApprove}
            />
          ) : null}
        </section>
      ) : null}

      {run.status === 'completed' && erasureReport ? (
        <section
          className="rounded-lg border border-border bg-card p-5 space-y-4"
          data-testid="erasure-certificate-section"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2">
                <ShieldCheck className="size-5 shrink-0 text-status-success-text" aria-hidden="true" />
                <h2 className="text-lg font-semibold text-foreground">
                  {t('data_exit.erasure.certificate.title', 'Minimized Erasure Certificate')}
                </h2>
              </div>
              <p className="break-all text-xs font-mono text-muted-foreground" data-testid="erasure-certificate-sha256">
                SHA-256: {erasureReport.certificateSha256}
              </p>
            </div>
            <Button asChild variant="outline" size="sm" data-testid="erasure-download-certificate">
              <a href={certificateDownloadHref(run.id)} download>
                <Download className="mr-1.5 size-4" aria-hidden="true" />
                {t('data_exit.erasure.certificate.download', 'Download Certificate (JSON)')}
              </a>
            </Button>
          </div>

          <dl className="grid grid-cols-2 gap-4 md:grid-cols-4 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">{t('data_exit.erasure.confirm.mode', 'Mode')}</dt>
              <dd className="font-medium">
                {erasureReport.mode === 'hard_delete'
                  ? t('data_exit.erasure.modes.hard_delete', 'Permanent Delete (Art. 17)')
                  : t('data_exit.erasure.modes.anonymize', 'Anonymize (Art. 17)')}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('data_exit.erasure.confirm.policy', 'Policy')}</dt>
              <dd className="font-medium">
                {t(`data_exit.erasure.policies.${erasureReport.policy}`, erasureReport.policy)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('data_exit.erasure.reasonLabel', 'Reason')}</dt>
              <dd className="font-medium">
                {erasureReport.reasonCode
                  ? t(`data_exit.erasure.reasons.${erasureReport.reasonCode}`, erasureReport.reasonCode)
                  : '—'}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('data_exit.erasure.ticketRefLabel', 'Ticket ref')}</dt>
              <dd className="font-mono text-xs">{erasureReport.ticketRef ?? '—'}</dd>
            </div>
          </dl>

          <ErasureClassesTable classes={erasureReport.classes} />

          <div className="rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground space-y-1">
            <div className="font-medium text-foreground">
              {t('data_exit.erasure.certificate.backupNoticeTitle', 'Backup & restore notice')}
            </div>
            <p>{erasureReport.backupRestoreNotice}</p>
          </div>
        </section>
      ) : null}

      {run.status === 'incomplete' ? (
        <section
          className="rounded-lg border border-border bg-card p-5 space-y-4"
          data-testid="erasure-interim-section"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <AlertTriangle className="size-5 text-status-warning-text" aria-hidden="true" />
                <h2 className="text-lg font-semibold text-foreground">
                  {t('data_exit.erasure.interim.title', 'Interim erasure summary')}
                </h2>
              </div>
              <p className="text-sm text-muted-foreground">
                {t(
                  'data_exit.erasure.interim.description',
                  'Some drivers did not finish. The final Erasure Certificate becomes downloadable once all drivers complete.',
                )}
              </p>
            </div>
            <Button
              type="button"
              onClick={() => void handleRetry()}
              disabled={submittingAction}
              data-testid="erasure-retry-button"
            >
              {submittingAction ? (
                <Spinner className="mr-1.5 size-4" />
              ) : (
                <RefreshCw className="mr-1.5 size-4" aria-hidden="true" />
              )}
              {t('data_exit.erasure.actions.retryIncomplete', 'Retry incomplete drivers')}
            </Button>
          </div>

          {interimSummary ? (
            <>
              <ErasureClassesTable classes={interimSummary.classes} />
              <div className="rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground space-y-1">
                <div className="font-medium text-foreground">
                  {t('data_exit.erasure.certificate.backupNoticeTitle', 'Backup & restore notice')}
                </div>
                <p>{interimSummary.backupRestoreNotice}</p>
              </div>
            </>
          ) : null}
        </section>
      ) : null}

      {run.status === 'completed' && !erasureReport && run.certificateExpired ? (
        <Alert status="information" data-testid="erasure-certificate-expired">
          <AlertTitle>{t('data_exit.erasure.certificate.expiredTitle', 'Certificate evidence expired')}</AlertTitle>
          <AlertDescription>
            {t(
              'data_exit.erasure.certificate.expiredBody',
              'The minimized erasure certificate payload exceeded its retention window and was purged. Scoped run status remains recorded for auditability.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}

function ErasureClassesTable({
  classes,
}: {
  classes: DataExitErasureReportPayload['classes']
}) {
  const t = useT()
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('data_exit.erasure.table.class', 'Class')}</TableHead>
            <TableHead>{t('data_exit.erasure.table.module', 'Module')}</TableHead>
            <TableHead>{t('data_exit.erasure.table.phase', 'Phase')}</TableHead>
            <TableHead>{t('data_exit.erasure.table.status', 'Status')}</TableHead>
            <TableHead className="text-right">{t('data_exit.erasure.table.deleted', 'Delete')}</TableHead>
            <TableHead className="text-right">{t('data_exit.erasure.table.anonymized', 'Anonymize')}</TableHead>
            <TableHead className="text-right">{t('data_exit.erasure.table.retained', 'Retained')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {classes.map((entry) => {
            const retainedCount = entry.retained.reduce((acc, r) => acc + r.count, 0)
            return (
              <TableRow key={entry.classId}>
                <TableCell className="font-mono text-xs">{entry.classId}</TableCell>
                <TableCell className="font-medium">{entry.moduleId}</TableCell>
                <TableCell>
                  <Badge variant="outline">
                    {t(`data_exit.erasure.phases.${entry.erasePhase}`, entry.erasePhase)}
                  </Badge>
                </TableCell>
                <TableCell>
                  <StatusBadge variant={statusVariant(entry.status === 'done' ? 'completed' : entry.status)} dot>
                    {t(`data_exit.status.${entry.status === 'done' ? 'completed' : entry.status}`, entry.status)}
                  </StatusBadge>
                </TableCell>
                <TableCell className="text-right tabular-nums">{formatNumber(entry.deleted)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatNumber(entry.anonymized)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatNumber(retainedCount)}</TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}
