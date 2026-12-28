"use client"

import * as React from 'react'
import { CheckCheck } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { Label } from '@open-mercato/ui/primitives/label'
import { RadioGroup } from '@open-mercato/ui/primitives/radio'
import { RadioField } from '@open-mercato/ui/primitives/radio-field'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { RUN_REVIEW_NOTE_MAX_LENGTH } from '../../data/validators'
import {
  formatDateTime,
  mapRunReviewDetail,
  type RunReviewDetailView,
  type RunReviewDispositionView,
} from '../types'

export const REVIEW_DISPOSITION_VARIANT: Record<RunReviewDispositionView, StatusBadgeVariant> = {
  acknowledged: 'success',
  escalated: 'warning',
  false_positive: 'info',
}

const DISPOSITION_OPTIONS: readonly RunReviewDispositionView[] = [
  'acknowledged',
  'escalated',
  'false_positive',
]

export function RunReviewSummaryBlock({
  review,
  testId = 'guardrails-review-summary',
}: {
  review: RunReviewDetailView
  testId?: string
}) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const reviewer = review.reviewedByName ?? review.reviewedByUserId
  const reviewedAt = formatDateTime(review.reviewedAt, locale, dateLocaleSettings) ?? review.reviewedAt
  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
      data-testid={testId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
          <CheckCheck className="size-3.5 shrink-0 text-status-success-text" />
          {t('agent_orchestrator.traces.detail.review.reviewedLabel')}
        </span>
        <StatusBadge variant={REVIEW_DISPOSITION_VARIANT[review.disposition]} dot>
          {t(`agent_orchestrator.traces.detail.review.disposition.${review.disposition}`)}
        </StatusBadge>
      </div>
      <p className="text-xs text-muted-foreground">
        {t('agent_orchestrator.traces.detail.review.reviewedByAt', undefined, {
          name: reviewer,
          at: reviewedAt,
        })}
      </p>
      {review.note ? (
        <p
          className="whitespace-pre-wrap break-words border-t border-border pt-2 text-sm text-foreground"
          data-testid={`${testId}-note`}
        >
          {review.note}
        </p>
      ) : null}
    </div>
  )
}

export type ReviewAcknowledgementDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  runId: string
  runUpdatedAt: string | null
  onAcknowledged: (review: RunReviewDetailView) => void
  onConflictReload?: () => void
}

export function ReviewAcknowledgementDialog({
  open,
  onOpenChange,
  runId,
  runUpdatedAt,
  onAcknowledged,
  onConflictReload,
}: ReviewAcknowledgementDialogProps) {
  const t = useT()
  const noteFieldId = React.useId()
  const [disposition, setDisposition] = React.useState<RunReviewDispositionView>('acknowledged')
  const [note, setNote] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)

  React.useEffect(() => {
    if (open) {
      setDisposition('acknowledged')
      setNote('')
    }
  }, [open])

  const { runMutation, retryLastMutation } = useGuardedMutation<{
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: 'agent_orchestrator.traces.review',
    blockedMessage: t('agent_orchestrator.proposal.flash.blocked'),
  })

  const submit = React.useCallback(async () => {
    if (submitting) return
    setSubmitting(true)
    try {
      let recorded: RunReviewDetailView | null = null
      await runMutation({
        operation: async () => {
          const call = await withScopedApiRequestHeaders(
            buildOptimisticLockHeader(runUpdatedAt),
            () =>
              apiCallOrThrow<{ review?: Record<string, unknown>; created?: boolean }>(
                `/api/agent_orchestrator/runs/${encodeURIComponent(runId)}/review`,
                {
                  method: 'POST',
                  body: JSON.stringify({
                    disposition,
                    ...(note.trim().length > 0 ? { note: note.trim() } : {}),
                  }),
                },
              ),
          )
          recorded = mapRunReviewDetail(call.result?.review)
        },
        context: { retryLastMutation },
      })
      if (recorded) {
        onAcknowledged(recorded)
      }
      flash(t('agent_orchestrator.traces.detail.review.flash.saved'), 'success')
      onOpenChange(false)
    } catch (err) {
      if (surfaceRecordConflict(err, t)) {
        onConflictReload?.()
        return
      }
      const status = (err as { status?: number } | null)?.status
      if (status === 409) {
        flash(t('agent_orchestrator.traces.detail.review.flash.conflict'), 'error')
        onConflictReload?.()
        onOpenChange(false)
        return
      }
      flash(
        err instanceof Error ? err.message : t('agent_orchestrator.traces.detail.review.flash.error'),
        'error',
      )
    } finally {
      setSubmitting(false)
    }
  }, [
    disposition,
    note,
    onAcknowledged,
    onConflictReload,
    onOpenChange,
    retryLastMutation,
    runId,
    runMutation,
    runUpdatedAt,
    submitting,
    t,
  ])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md"
        data-testid="review-acknowledgement-dialog"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            void submit()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('agent_orchestrator.traces.detail.review.dialogTitle')}</DialogTitle>
          <DialogDescription>
            {t('agent_orchestrator.traces.detail.review.dialogDescription')}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label>{t('agent_orchestrator.traces.detail.review.dispositionLabel')}</Label>
            <RadioGroup
              value={disposition}
              onValueChange={(value) => setDisposition(value as RunReviewDispositionView)}
              aria-label={t('agent_orchestrator.traces.detail.review.dispositionLabel')}
              className="gap-2.5"
            >
              {DISPOSITION_OPTIONS.map((option) => (
                <RadioField
                  key={option}
                  value={option}
                  disabled={submitting}
                  data-testid={`review-disposition-${option}`}
                  label={t(`agent_orchestrator.traces.detail.review.disposition.${option}`)}
                  description={t(
                    `agent_orchestrator.traces.detail.review.dispositionDescription.${option}`,
                  )}
                  containerClassName="rounded-lg border border-border p-3"
                />
              ))}
            </RadioGroup>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={noteFieldId}>
              {t('agent_orchestrator.traces.detail.review.noteLabel')}
            </Label>
            <Textarea
              id={noteFieldId}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder={t('agent_orchestrator.traces.detail.review.notePlaceholder')}
              maxLength={RUN_REVIEW_NOTE_MAX_LENGTH}
              showCount
              rows={3}
              disabled={submitting}
              data-testid="review-note-input"
            />
          </div>

          <div className="flex items-center gap-2 pt-1">
            <span className="text-xs text-muted-foreground">
              <KbdShortcut keys={['⌘', 'Enter']} />
            </span>
            <Button
              type="button"
              variant="outline"
              className="ml-auto"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              {t('agent_orchestrator.traces.detail.review.cancel')}
            </Button>
            <Button
              type="button"
              onClick={() => void submit()}
              disabled={submitting}
              data-testid="review-submit-button"
            >
              {t('agent_orchestrator.traces.detail.review.confirm')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
