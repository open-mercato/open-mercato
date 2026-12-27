'use client'

import * as React from 'react'
import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Input } from '@open-mercato/ui/primitives/input'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Label } from '@open-mercato/ui/primitives/label'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { FieldDiffCard } from '@open-mercato/ui/ai/parts/FieldDiffCard'
import type {
  AiPendingActionCardFieldDiff,
  AiPendingActionCardRecordDiff,
} from '@open-mercato/ui/ai/parts/types'
import { ErrorMessage, LoadingMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import {
  OPTIONAL_REQUEST_HEADERS,
  PENDING_ACTIONS_API_PATH,
  PENDING_ACTIONS_HREF,
  formatDateTime,
  pendingActionChannelLabel,
  pendingActionErrorMessage,
  pendingActionOperationLabel,
  pendingActionOperationVariant,
  pendingActionStatusLabel,
  pendingActionStatusVariant,
  type PendingActionItem,
} from '../../../../../components/pending-actions/pendingActionsShared'
import { RequesterLabel } from '../../../../../components/pending-actions/RequesterLabel'
import { useRequesterLabels } from '../../../../../components/pending-actions/useRequesterLabels'
import { refreshPendingActionsNavBadge } from '../../../../../components/pending-actions/pendingActionsNavBadge'
import {
  NO_RESOLVER_SIDE_EFFECTS_MESSAGE,
  type AiPendingActionReconciliationOutcome,
} from '../../../../../lib/pending-action-types'

export const REJECT_REASON_MAX_LENGTH = 500
export const RECONCILE_REASON_MAX_LENGTH = 500
export const RECONCILE_RECORD_ID_MAX_LENGTH = 256
const EXECUTING_POLL_INTERVAL_MS = 5_000

type ApiErrorBody = { error?: unknown; code?: unknown }

type ConfirmResponse = {
  ok?: boolean
  pendingAction?: PendingActionItem
  mutationResult?: { error?: { code?: unknown; message?: unknown } | null } | null
}

type DetailLoadResult =
  | { kind: 'found'; action: PendingActionItem }
  | { kind: 'not_found' }

export class PendingActionRequestError extends Error {
  readonly status: number
  readonly code: string | null

  constructor(status: number, code: string | null) {
    super(`[internal] Pending action request failed (${status}${code ? `, ${code}` : ''})`)
    this.name = 'PendingActionRequestError'
    this.status = status
    this.code = code
  }
}

function readErrorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const code = (body as ApiErrorBody).code
  return typeof code === 'string' && code.length > 0 ? code : null
}

function actionEndpoint(id: string, suffix?: 'confirm' | 'cancel' | 'reconcile'): string {
  const base = `${PENDING_ACTIONS_API_PATH}/${encodeURIComponent(id)}`
  return suffix ? `${base}/${suffix}` : base
}

async function loadPendingAction(id: string): Promise<DetailLoadResult> {
  const call = await apiCall<PendingActionItem>(actionEndpoint(id), {
    headers: OPTIONAL_REQUEST_HEADERS,
  })
  if (call.status === 404 || call.status === 400) return { kind: 'not_found' }
  if (!call.ok || !call.result) {
    throw new PendingActionRequestError(call.status, readErrorCode(call.result))
  }
  return { kind: 'found', action: call.result }
}

async function postDecision<TResult>(
  id: string,
  suffix: 'confirm' | 'cancel' | 'reconcile',
  body: Record<string, unknown>,
): Promise<TResult> {
  const call = await apiCall<TResult>(actionEndpoint(id, suffix), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...OPTIONAL_REQUEST_HEADERS },
    body: JSON.stringify(body),
  })
  if (!call.ok) {
    throw new PendingActionRequestError(call.status, readErrorCode(call.result))
  }
  return (call.result ?? {}) as TResult
}

function errorCodeOf(error: unknown): string | null {
  return error instanceof PendingActionRequestError ? error.code : null
}

type DetailRowProps = { label: string; children: React.ReactNode }

function DetailRow({ label, children }: DetailRowProps) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  )
}

type RejectDialogProps = {
  open: boolean
  submitting: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (reason: string) => void
}

export function RejectPendingActionDialog({ open, submitting, onOpenChange, onSubmit }: RejectDialogProps) {
  const t = useT()
  const [reason, setReason] = React.useState('')

  React.useEffect(() => {
    if (!open) setReason('')
  }, [open])

  const submit = React.useCallback(() => {
    if (submitting) return
    onSubmit(reason.trim())
  }, [onSubmit, reason, submitting])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        submit()
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        onOpenChange(false)
      }
    },
    [onOpenChange, submit],
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onKeyDown={handleKeyDown} data-pending-action-reject-dialog>
        <DialogHeader>
          <DialogTitle>{t('ai_assistant.pendingActions.rejectDialog.title', 'Reject this AI action?')}</DialogTitle>
          <DialogDescription>
            {t(
              'ai_assistant.pendingActions.rejectDialog.description',
              'The action will not run. The requester sees the reason you give.',
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Label htmlFor="pending-action-reject-reason">
            {t('ai_assistant.pendingActions.rejectDialog.reasonLabel', 'Reason (optional)')}
          </Label>
          <Textarea
            id="pending-action-reject-reason"
            value={reason}
            maxLength={REJECT_REASON_MAX_LENGTH}
            onChange={(event) => setReason(event.target.value)}
            placeholder={t(
              'ai_assistant.pendingActions.rejectDialog.reasonPlaceholder',
              'Why is this action rejected?',
            )}
          />
          <p className="text-xs text-muted-foreground">
            {t('ai_assistant.pendingActions.rejectDialog.reasonCounter', '{count} / {max}', {
              count: String(reason.length),
              max: String(REJECT_REASON_MAX_LENGTH),
            })}
          </p>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            {t('ai_assistant.pendingActions.rejectDialog.cancel', 'Cancel')}
          </Button>
          <Button type="button" variant="destructive" onClick={submit} disabled={submitting}>
            {t('ai_assistant.pendingActions.rejectDialog.submit', 'Reject action')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

type ReconcileDialogProps = {
  open: boolean
  submitting: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (payload: {
    outcome: AiPendingActionReconciliationOutcome
    auditVerified: true
    reason: string
    recordId: string
  }) => void
}

export function ReconcilePendingActionDialog({
  open,
  submitting,
  onOpenChange,
  onSubmit,
}: ReconcileDialogProps) {
  const t = useT()
  const [outcome, setOutcome] = React.useState<AiPendingActionReconciliationOutcome>('not_applied')
  const [auditVerified, setAuditVerified] = React.useState(false)
  const [reason, setReason] = React.useState('')
  const [recordId, setRecordId] = React.useState('')

  React.useEffect(() => {
    if (!open) {
      setOutcome('not_applied')
      setAuditVerified(false)
      setReason('')
      setRecordId('')
    }
  }, [open])

  const submit = React.useCallback(() => {
    if (submitting || !auditVerified) return
    onSubmit({
      outcome,
      auditVerified: true,
      reason: reason.trim(),
      recordId: outcome === 'applied' ? recordId.trim() : '',
    })
  }, [auditVerified, onSubmit, outcome, reason, recordId, submitting])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        submit()
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        onOpenChange(false)
      }
    },
    [onOpenChange, submit],
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onKeyDown={handleKeyDown} data-pending-action-reconcile-dialog>
        <DialogHeader>
          <DialogTitle>
            {t('ai_assistant.pendingActions.reconcileDialog.title', 'Reconcile executing AI action')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'ai_assistant.pendingActions.reconcileDialog.description',
              'Record the outcome verified in the target system audit records. This action will never be replayed automatically.',
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <fieldset className="flex flex-col gap-2">
            <legend className="text-xs font-medium text-muted-foreground">
              {t('ai_assistant.pendingActions.reconcileDialog.outcomeLabel', 'Verified outcome')}
            </legend>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant={outcome === 'not_applied' ? 'default' : 'outline'}
                size="sm"
                aria-pressed={outcome === 'not_applied'}
                onClick={() => setOutcome('not_applied')}
                data-pending-action-reconcile-outcome-not-applied
              >
                {t('ai_assistant.pendingActions.reconcileDialog.outcomeNotApplied', 'Confirmed not applied')}
              </Button>
              <Button
                type="button"
                variant={outcome === 'applied' ? 'default' : 'outline'}
                size="sm"
                aria-pressed={outcome === 'applied'}
                onClick={() => setOutcome('applied')}
                data-pending-action-reconcile-outcome-applied
              >
                {t('ai_assistant.pendingActions.reconcileDialog.outcomeApplied', 'Confirmed applied')}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {outcome === 'not_applied'
                ? t(
                    'ai_assistant.pendingActions.reconcileDialog.outcomeNotAppliedHelp',
                    'Marks this action as failed so a fresh proposal can be requested safely.',
                  )
                : t(
                    'ai_assistant.pendingActions.reconcileDialog.outcomeAppliedHelp',
                    'Marks this action as approved and completed so it cannot run again.',
                  )}
            </p>
          </fieldset>

          {outcome === 'applied' ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor="pending-action-reconcile-record-id">
                {t('ai_assistant.pendingActions.reconcileDialog.recordIdLabel', 'Affected record ID (optional)')}
              </Label>
              <Input
                id="pending-action-reconcile-record-id"
                value={recordId}
                maxLength={RECONCILE_RECORD_ID_MAX_LENGTH}
                onChange={(event) => setRecordId(event.target.value)}
                placeholder={t(
                  'ai_assistant.pendingActions.reconcileDialog.recordIdPlaceholder',
                  'ID found in audit records',
                )}
              />
            </div>
          ) : null}

          <div className="flex flex-col gap-2">
            <Label htmlFor="pending-action-reconcile-reason">
              {t('ai_assistant.pendingActions.reconcileDialog.reasonLabel', 'Audit note (optional)')}
            </Label>
            <Textarea
              id="pending-action-reconcile-reason"
              value={reason}
              maxLength={RECONCILE_REASON_MAX_LENGTH}
              onChange={(event) => setReason(event.target.value)}
              placeholder={t(
                'ai_assistant.pendingActions.reconcileDialog.reasonPlaceholder',
                'Reference the audit entry or finding',
              )}
            />
            <p className="text-xs text-muted-foreground">
              {t('ai_assistant.pendingActions.rejectDialog.reasonCounter', '{count} / {max}', {
                count: String(reason.length),
                max: String(RECONCILE_REASON_MAX_LENGTH),
              })}
            </p>
          </div>

          <div className="flex items-start gap-2">
            <Checkbox
              id="pending-action-reconcile-verified"
              checked={auditVerified}
              onCheckedChange={(checked) => setAuditVerified(checked === true)}
              data-pending-action-reconcile-verified
            />
            <Label htmlFor="pending-action-reconcile-verified" className="text-sm font-normal leading-snug">
              {t(
                'ai_assistant.pendingActions.reconcileDialog.auditVerifiedLabel',
                'I verified the target system audit records before recording this outcome.',
              )}
            </Label>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            {t('ai_assistant.pendingActions.rejectDialog.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            variant={outcome === 'not_applied' ? 'destructive' : 'default'}
            onClick={submit}
            disabled={submitting || !auditVerified}
            data-pending-action-reconcile-submit
          >
            {t('ai_assistant.pendingActions.reconcileDialog.submit', 'Record reconciliation')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

type MutationContext = {
  formId: string
  resourceKind: string
  resourceId: string
  data: PendingActionItem | null
  retryLastMutation: () => Promise<boolean>
}

export function PendingActionDetailPageClient({ id }: { id: string }) {
  const t = useT()
  const [rejectOpen, setRejectOpen] = React.useState(false)
  const [reconcileOpen, setReconcileOpen] = React.useState(false)
  const [submitting, setSubmitting] = React.useState<'confirm' | 'cancel' | 'reconcile' | null>(null)

  const query = useQuery<DetailLoadResult>({
    queryKey: ['ai_assistant', 'pending_actions', 'detail', id],
    queryFn: () => loadPendingAction(id),
    retry: false,
    refetchInterval: (currentQuery) => {
      const data = currentQuery.state.data
      if (data?.kind !== 'found') return false
      if (data.action.status !== 'executing') return false
      const reconciliation = data.action.reconciliation
      if (reconciliation?.eligible) return false
      if (reconciliation && !reconciliation.stale && reconciliation.retryAfterSeconds > 0) {
        return Math.min(EXECUTING_POLL_INTERVAL_MS, Math.max(1_000, reconciliation.retryAfterSeconds * 1000))
      }
      return EXECUTING_POLL_INTERVAL_MS
    },
  })

  const action = query.data?.kind === 'found' ? query.data.action : null
  const executingReconciliation = action?.status === 'executing' ? action.reconciliation ?? null : null
  const [nowMs, setNowMs] = React.useState(() => Date.now())

  React.useEffect(() => {
    if (!executingReconciliation || executingReconciliation.stale || executingReconciliation.retryAfterSeconds <= 0) {
      return
    }
    setNowMs(Date.now())
    const timer = window.setInterval(() => {
      setNowMs(Date.now())
    }, 1_000)
    return () => {
      window.clearInterval(timer)
    }
  }, [executingReconciliation, query.dataUpdatedAt])

  const remainingRetrySeconds = React.useMemo(() => {
    if (!executingReconciliation || executingReconciliation.stale || executingReconciliation.retryAfterSeconds <= 0) {
      return 0
    }
    const baseMs = query.dataUpdatedAt > 0 ? query.dataUpdatedAt : nowMs
    const elapsedSeconds = Math.max(0, Math.floor((nowMs - baseMs) / 1_000))
    return Math.max(0, executingReconciliation.retryAfterSeconds - elapsedSeconds)
  }, [executingReconciliation, nowMs, query.dataUpdatedAt])

  const requesterIds = React.useMemo(() => [action?.requester.userId ?? null], [action])
  const requesterLabels = useRequesterLabels(requesterIds)

  const mutationContextId = `ai_assistant.pending_action:${id}`
  const { runMutation, retryLastMutation } = useGuardedMutation<MutationContext>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const injectionContext = React.useMemo<MutationContext>(
    () => ({
      formId: mutationContextId,
      resourceKind: 'ai_assistant.pending_action',
      resourceId: id,
      data: action,
      retryLastMutation,
    }),
    [action, id, mutationContextId, retryLastMutation],
  )

  const afterDecision = React.useCallback(async () => {
    await query.refetch()
    void refreshPendingActionsNavBadge(t)
  }, [query, t])

  const deciding = React.useRef(false)
  const handleApprove = React.useCallback(async () => {
    if (submitting || deciding.current) return
    deciding.current = true
    setSubmitting('confirm')
    try {
      const result = await runMutation({
        operation: () => postDecision<ConfirmResponse>(id, 'confirm', {}),
        context: injectionContext,
        mutationPayload: { decision: 'confirm' },
      })
      const handlerError = result.mutationResult?.error
      if (result.ok === false || handlerError) {
        flash(pendingActionErrorMessage(t, 'execution_failed'), 'error')
      } else {
        flash(t('ai_assistant.pendingActions.flash.approved', 'AI action approved.'), 'success')
      }
    } catch (error) {
      flash(pendingActionErrorMessage(t, errorCodeOf(error)), 'error')
    } finally {
      try { await afterDecision() } finally {
        deciding.current = false
        setSubmitting(null)
      }
    }
  }, [afterDecision, id, injectionContext, runMutation, submitting, t])

  const handleReject = React.useCallback(
    async (reason: string) => {
      if (submitting || deciding.current) return
      deciding.current = true
      setSubmitting('cancel')
      try {
        await runMutation({
          operation: () => postDecision(id, 'cancel', reason ? { reason } : {}),
          context: injectionContext,
          mutationPayload: { decision: 'cancel', reason },
        })
        setRejectOpen(false)
        flash(t('ai_assistant.pendingActions.flash.rejected', 'AI action rejected.'), 'success')
      } catch (error) {
        flash(pendingActionErrorMessage(t, errorCodeOf(error)), 'error')
      } finally {
        try { await afterDecision() } finally {
          deciding.current = false
          setSubmitting(null)
        }
      }
    },
    [afterDecision, id, injectionContext, runMutation, submitting, t],
  )

  const handleReconcile = React.useCallback(
    async (payload: {
      outcome: AiPendingActionReconciliationOutcome
      auditVerified: true
      reason: string
      recordId: string
    }) => {
      if (submitting || deciding.current) return
      deciding.current = true
      setSubmitting('reconcile')
      try {
        await runMutation({
          operation: () =>
            postDecision(id, 'reconcile', {
              outcome: payload.outcome,
              auditVerified: payload.auditVerified,
              ...(payload.reason ? { reason: payload.reason } : {}),
              ...(payload.outcome === 'applied' && payload.recordId ? { recordId: payload.recordId } : {}),
            }),
          context: injectionContext,
          mutationPayload: { decision: 'reconcile', outcome: payload.outcome },
        })
        setReconcileOpen(false)
        flash(
          t('ai_assistant.pendingActions.flash.reconciled', 'AI action reconciliation recorded.'),
          'success',
        )
      } catch (error) {
        flash(pendingActionErrorMessage(t, errorCodeOf(error)), 'error')
      } finally {
        try { await afterDecision() } finally {
          deciding.current = false
          setSubmitting(null)
        }
      }
    },
    [afterDecision, id, injectionContext, runMutation, submitting, t],
  )

  if (query.isLoading) {
    return <LoadingMessage label={t('ai_assistant.pendingActions.detail.loading', 'Loading AI action…')} />
  }

  if (query.data?.kind === 'not_found') {
    return (
      <RecordNotFoundState
        label={t('ai_assistant.pendingActions.detail.notFound', 'AI action not found')}
        description={t(
          'ai_assistant.pendingActions.detail.notFoundDescription',
          'It may have been removed, or you cannot access it.',
        )}
        backHref={PENDING_ACTIONS_HREF}
        backLabel={t('ai_assistant.pendingActions.detail.back', 'Back to pending AI actions')}
      />
    )
  }

  if (query.error || !action) {
    return (
      <ErrorMessage
        label={t('ai_assistant.pendingActions.detail.loadError', 'Failed to load the AI action.')}
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
            {t('ai_assistant.pendingActions.detail.retry', 'Try again')}
          </Button>
        }
      />
    )
  }

  const isPending = action.status === 'pending'
  const isExecuting = action.status === 'executing'
  const isCancelled = action.status === 'cancelled'
  const reconciliationState = isExecuting ? action.reconciliation ?? null : null
  const reconciliationRecord = action.executionResult?.reconciliation ?? null
  const rejectionReason = isCancelled ? action.executionResult?.error?.message?.trim() : null
  const executionError = isCancelled || reconciliationRecord ? null : action.executionResult?.error ?? null
  const executedRecordId = action.executionResult?.recordId ?? null
  const fieldDiff = action.fieldDiff as unknown as AiPendingActionCardFieldDiff[]
  const records = action.records as unknown as AiPendingActionCardRecordDiff[] | null
  const operation = action.operation ?? null
  const parameterNames = action.providedParameterNames
  const hasLegacyNoPreviewMessage = action.sideEffectsSummary === NO_RESOLVER_SIDE_EFFECTS_MESSAGE
  const showPreviewFallback = parameterNames !== undefined || hasLegacyNoPreviewMessage

  return (
    <div className="flex flex-col gap-6" data-pending-action-detail>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <Link href={PENDING_ACTIONS_HREF} className="text-xs text-muted-foreground hover:underline">
            {t('ai_assistant.pendingActions.detail.back', 'Back to pending AI actions')}
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-mono text-base font-semibold">{action.toolName}</h2>
            {operation ? (
              <StatusBadge variant={pendingActionOperationVariant(operation)} dot>
                {pendingActionOperationLabel(t, operation)}
              </StatusBadge>
            ) : null}
            <StatusBadge variant={pendingActionStatusVariant(action.status)} dot>
              {pendingActionStatusLabel(t, action.status)}
            </StatusBadge>
          </div>
          {action.sideEffectsSummary && !hasLegacyNoPreviewMessage ? (
            <p className="text-sm text-muted-foreground">{action.sideEffectsSummary}</p>
          ) : null}
        </div>
        {isPending ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setRejectOpen(true)}
              disabled={submitting !== null}
              data-pending-action-reject
            >
              {t('ai_assistant.pendingActions.actions.reject', 'Reject')}
            </Button>
            <Button
              type="button"
              variant={operation === 'delete' ? 'destructive-solid' : 'default'}
              onClick={() => void handleApprove()}
              disabled={submitting !== null}
              data-pending-action-approve
            >
              {t('ai_assistant.pendingActions.actions.approve', 'Approve')}
            </Button>
          </div>
        ) : null}
        {reconciliationState?.canReconcile && reconciliationState.eligible ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setReconcileOpen(true)}
              disabled={submitting !== null}
              data-pending-action-reconcile
            >
              {t('ai_assistant.pendingActions.actions.reconcile', 'Reconcile')}
            </Button>
          </div>
        ) : null}
      </div>

      {isExecuting ? (
        <Alert
          status={reconciliationState?.eligible ? 'warning' : 'information'}
          data-pending-action-executing-alert
        >
          <AlertTitle>
            {reconciliationState?.eligible
              ? t(
                  'ai_assistant.pendingActions.detail.executingStaleTitle',
                  'Execution requires audit reconciliation',
                )
              : t('ai_assistant.pendingActions.detail.executingTitle', 'Execution in progress')}
          </AlertTitle>
          <AlertDescription className="flex flex-col gap-1">
            <span>
              {reconciliationState?.eligible
                ? t(
                    'ai_assistant.pendingActions.detail.executingStaleDescription',
                    'This action has exceeded the execution safety window without a recorded result. Elapsed time never replays it automatically; verify target-system audit records before recording an outcome.',
                  )
                : reconciliationState?.stale && reconciliationState.executionActive
                  ? t(
                      'ai_assistant.pendingActions.detail.executingStillActiveDescription',
                      'This action is still actively running on a worker. Manual reconciliation stays locked until execution finishes.',
                    )
                  : t(
                      'ai_assistant.pendingActions.detail.executingDescription',
                      'This action cannot be confirmed, cancelled, or replayed automatically while execution is unresolved.',
                    )}
            </span>
            {reconciliationState && !reconciliationState.stale && remainingRetrySeconds > 0 ? (
              <span>
                {t(
                  'ai_assistant.pendingActions.detail.executingRetryAfter',
                  'Manual reconciliation unlocks in {seconds}s if no result arrives.',
                  { seconds: String(remainingRetrySeconds) },
                )}
              </span>
            ) : null}
            <span className="font-mono text-xs">
              {t('ai_assistant.pendingActions.detail.auditActionId', 'Pending action ID: {id}', { id: action.id })}
            </span>
            {reconciliationState?.correlationId ? (
              <span className="font-mono text-xs">
                {t('ai_assistant.pendingActions.detail.auditCorrelationId', 'Correlation ID: {id}', {
                  id: reconciliationState.correlationId,
                })}
              </span>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <dl className="grid grid-cols-1 gap-4 rounded-md border border-border p-4 sm:grid-cols-2 lg:grid-cols-3">
        <DetailRow label={t('ai_assistant.pendingActions.columns.tool', 'Tool')}>
          <span className="font-mono text-xs">{action.toolName}</span>
        </DetailRow>
        <DetailRow label={t('ai_assistant.pendingActions.columns.operation', 'Operation')}>
          <span data-pending-action-operation={operation ?? undefined}>
            {pendingActionOperationLabel(t, operation)}
          </span>
        </DetailRow>
        <DetailRow label={t('ai_assistant.pendingActions.columns.channel', 'Channel')}>
          {pendingActionChannelLabel(t, action.channel)}
        </DetailRow>
        <DetailRow label={t('ai_assistant.pendingActions.columns.requester', 'Requester')}>
          <RequesterLabel requester={action.requester} labels={requesterLabels} />
        </DetailRow>
        <DetailRow label={t('ai_assistant.pendingActions.columns.target', 'Target')}>
          {action.targetEntityType || action.targetRecordId ? (
            <span className="flex flex-col gap-0.5">
              <span>{action.targetEntityType ?? '—'}</span>
              {action.targetRecordId ? (
                <span className="font-mono text-xs text-muted-foreground">{action.targetRecordId}</span>
              ) : null}
            </span>
          ) : (
            '—'
          )}
        </DetailRow>
        <DetailRow label={t('ai_assistant.pendingActions.columns.createdAt', 'Created')}>
          {formatDateTime(action.createdAt)}
        </DetailRow>
        <DetailRow label={t('ai_assistant.pendingActions.columns.expiresAt', 'Expires')}>
          {formatDateTime(action.expiresAt)}
        </DetailRow>
        {action.resolvedAt ? (
          <DetailRow label={t('ai_assistant.pendingActions.detail.resolvedAt', 'Decided')}>
            {formatDateTime(action.resolvedAt)}
          </DetailRow>
        ) : null}
      </dl>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold">
          {t('ai_assistant.pendingActions.detail.changes', 'Proposed changes')}
        </h3>
        <div className="rounded-md border border-border p-4">
          {showPreviewFallback ? (
            <div className="flex flex-col gap-2 text-sm text-muted-foreground">
              <p>{t('ai_assistant.pendingActions.detail.previewUnavailable')}</p>
              {parameterNames && parameterNames.length > 0 ? (
                <dl>
                  <DetailRow label={t('ai_assistant.pendingActions.detail.providedParameters')}>
                    <span className="break-all font-mono text-xs">{parameterNames.join(', ')}</span>
                  </DetailRow>
                </dl>
              ) : null}
            </div>
          ) : (
            <FieldDiffCard fieldDiff={fieldDiff} records={records} operation={operation} />
          )}
        </div>
      </section>

      {rejectionReason ? (
        <Alert status="information" data-pending-action-rejection-reason>
          <AlertTitle>{pendingActionStatusLabel(t, 'cancelled')}</AlertTitle>
          <AlertDescription>{rejectionReason}</AlertDescription>
        </Alert>
      ) : null}

      {executionError ? (
        <Alert status="error" data-pending-action-execution-error>
          <AlertTitle>{t('ai_assistant.pendingActions.detail.executionFailed', 'Execution failed')}</AlertTitle>
          <AlertDescription>{executionError.message}</AlertDescription>
        </Alert>
      ) : null}

      {reconciliationRecord ? (
        <Alert
          status={reconciliationRecord.outcome === 'applied' ? 'success' : 'information'}
          data-pending-action-reconciled
        >
          <AlertTitle>
            {reconciliationRecord.outcome === 'applied'
              ? t('ai_assistant.pendingActions.detail.reconciledApplied', 'Reconciled as applied')
              : t('ai_assistant.pendingActions.detail.reconciledNotApplied', 'Reconciled as not applied')}
          </AlertTitle>
          <AlertDescription className="flex flex-col gap-1">
            <span>
              {t('ai_assistant.pendingActions.detail.reconciledAt', 'Verified on {date}', {
                date: formatDateTime(reconciliationRecord.reconciledAt),
              })}
            </span>
            {executedRecordId ? (
              <span>
                {t('ai_assistant.pendingActions.detail.executedRecord', 'Record {id}', { id: executedRecordId })}
              </span>
            ) : null}
            {reconciliationRecord.reason ? <span>{reconciliationRecord.reason}</span> : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {!isCancelled && !reconciliationRecord && !executionError && executedRecordId ? (
        <Alert status="success" data-pending-action-execution-result>
          <AlertTitle>{t('ai_assistant.pendingActions.detail.executed', 'Action applied')}</AlertTitle>
          <AlertDescription>
            {t('ai_assistant.pendingActions.detail.executedRecord', 'Record {id}', { id: executedRecordId })}
          </AlertDescription>
        </Alert>
      ) : null}

      <RejectPendingActionDialog
        open={rejectOpen}
        submitting={submitting === 'cancel'}
        onOpenChange={setRejectOpen}
        onSubmit={(reason) => void handleReject(reason)}
      />
      <ReconcilePendingActionDialog
        open={reconcileOpen}
        submitting={submitting === 'reconcile'}
        onOpenChange={setReconcileOpen}
        onSubmit={(payload) => void handleReconcile(payload)}
      />
    </div>
  )
}

export default PendingActionDetailPageClient
