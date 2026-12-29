"use client"

import * as React from 'react'
import { ChevronDown, Eye, ShieldAlert } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '../../primitives/button'
import { useAiShortcuts } from '../useAiShortcuts'
import type { AiUiPartProps } from '../ui-part-registry'
import { confirmPendingAction, cancelPendingAction } from './pending-action-api'
import { useAiPendingActionPolling } from './useAiPendingActionPolling'
import { FieldDiffCard } from './FieldDiffCard'
import { ConfirmationCard, ConfirmationErrorAlert } from './ConfirmationCard'
import { MutationResultCard } from './MutationResultCard'
import type { AiPendingActionCardAction } from './types'

/**
 * Mutation-approval preview card. Rendered by the server-emitted
 * `mutation-preview-card` UI part (spec §9.2).
 *
 * Responsibilities:
 * - Fetch the current pending-action row via the shared polling hook so the
 *   card recovers state on page reload (reconnect behavior).
 * - Render the top-level `fieldDiff` OR a per-record `records[]` summary
 *   with a drill-in link.
 * - Provide `Confirm` / `Cancel` / `Review Details` actions with shared
 *   keyboard shortcuts (`Cmd/Ctrl+Enter` → confirm, `Escape` → cancel).
 * - Flip to the {@link ConfirmationCard} once the user confirms, and
 *   further to the {@link MutationResultCard} once the row becomes
 *   terminal.
 */
export interface MutationPreviewCardPayload {
  /** Optional server-serialized pending action snapshot for the initial render. */
  pendingAction?: AiPendingActionCardAction
}

export interface MutationPreviewCardProps extends AiUiPartProps {
  /** Optional injected action for tests — bypasses the polling fetch. */
  initialAction?: AiPendingActionCardAction
  /** Endpoint base override for tests. */
  endpoint?: string
}

function summarizeBatch(
  records: NonNullable<AiPendingActionCardAction['records']>,
): { count: number; labels: string[] } {
  const labels = records.slice(0, 3).map((record) => record.label)
  return { count: records.length, labels }
}

function isTerminalAction(candidate: AiPendingActionCardAction | null | undefined): boolean {
  if (!candidate) return false
  return (
    candidate.status === 'confirmed' ||
    candidate.status === 'failed' ||
    candidate.status === 'cancelled' ||
    candidate.status === 'expired' ||
    Boolean(candidate.executionResult?.error)
  )
}

export function MutationPreviewCard(props: MutationPreviewCardProps) {
  const t = useT()
  const pendingActionId = props.pendingActionId ?? ''
  const payload = (props.payload as MutationPreviewCardPayload | undefined) ?? {}
  const injected = props.initialAction ?? payload.pendingAction ?? null

  const { action: polled, refresh, unavailable } = useAiPendingActionPolling({
    pendingActionId,
    endpoint: props.endpoint,
    disabled: !pendingActionId,
  })

  const [expanded, setExpanded] = React.useState(false)
  const [phase, setPhase] = React.useState<'preview' | 'confirming'>('preview')
  const [isConfirming, setIsConfirming] = React.useState(false)
  const [isCancelling, setIsCancelling] = React.useState(false)
  const [confirmSnapshot, setConfirmSnapshot] = React.useState<AiPendingActionCardAction | null>(null)
  const confirmInFlightRef = React.useRef(false)
  const cancelInFlightRef = React.useRef(false)
  const [confirmError, setConfirmError] = React.useState<{
    status: number
    code?: string
    message: string
    extra?: Record<string, unknown>
  } | null>(null)

  // Prefer the freshest terminal or non-pending snapshot so a stale/failed
  // post-confirm poll cannot briefly revert the card back to an active Cancel.
  // When a confirm response lost a claim race to a terminal row without a
  // persisted `executionResult` (e.g. TTL expiry), preserve the localized
  // `mutationResult.error` returned in the confirm response across polls.
  const baseAction = isTerminalAction(polled)
    ? polled
    : isTerminalAction(confirmSnapshot)
      ? confirmSnapshot
      : polled && polled.status !== 'pending'
        ? polled
        : confirmSnapshot ?? polled ?? injected
  const action =
    baseAction &&
    baseAction.executionResult == null &&
    confirmSnapshot?.status === baseAction.status &&
    confirmSnapshot.executionResult?.error
      ? { ...baseAction, executionResult: confirmSnapshot.executionResult }
      : baseAction

  const handleConfirm = React.useCallback(async () => {
    if (!pendingActionId) return
    if (phase !== 'preview' || confirmInFlightRef.current || cancelInFlightRef.current) return
    confirmInFlightRef.current = true
    setIsConfirming(true)
    setPhase('confirming')
    setConfirmError(null)
    let keepConfirming = false
    try {
      const result = await confirmPendingAction(pendingActionId, {
        endpoint: props.endpoint,
      })
      if (!result.ok) {
        // Network / timeout / 4xx / 5xx — rewind the card to the preview
        // phase, which renders the envelope inline (e.g. the 412
        // `stale_version` refusal with the stale rows) so the operator can
        // read the error, ask for a re-proposal, or retry.
        setConfirmError(result.error)
        setPhase('preview')
        void refresh()
        return
      }
      const returnedAction = result.data?.pendingAction ?? null
      const nextSnapshot =
        returnedAction &&
        returnedAction.status !== 'pending' &&
        returnedAction.executionResult == null &&
        result.data?.mutationResult?.error != null
          ? { ...returnedAction, executionResult: result.data.mutationResult }
          : returnedAction
      if (nextSnapshot) {
        setConfirmSnapshot(nextSnapshot)
      }
      // HTTP 200 path. The dispatcher returns `ok: false` AND a populated
      // `mutationResult.error` when the wrapped tool handler failed inside
      // the confirm route — the row is already in a terminal state but the
      // overall HTTP call succeeded. Treat that as a confirm error too so
      // the alert renders inline instead of leaving the card on the
      // generic "applying…" spinner forever.
      const handlerError = result.data?.mutationResult?.error
      if (result.data?.ok === false || handlerError) {
        const mappedCode =
          typeof handlerError?.code === 'string' && handlerError.code.length > 0
            ? handlerError.code
            : 'execution_failed'
        setConfirmError({
          status: 200,
          code: mappedCode,
          message:
            handlerError?.message ??
            t(
              'ai_assistant.chat.mutation_cards.preview.handlerError',
              'The mutation handler reported an error. Review the details and re-propose if needed.',
            ),
        })
        await refresh()
        return
      }
      if (result.data?.pendingAction?.status !== 'pending') {
        keepConfirming = true
      }
      await refresh()
    } finally {
      if (!keepConfirming) {
        confirmInFlightRef.current = false
        setIsConfirming(false)
      }
    }
  }, [pendingActionId, phase, props.endpoint, refresh, t])

  const handleCancel = React.useCallback(async () => {
    if (!pendingActionId) return
    if (confirmInFlightRef.current || cancelInFlightRef.current) return
    cancelInFlightRef.current = true
    setIsCancelling(true)
    try {
      const result = await cancelPendingAction(pendingActionId, {
        endpoint: props.endpoint,
      })
      if (!result.ok) {
        const extraPendingAction = result.error.extra?.pendingAction
        if (
          extraPendingAction &&
          typeof extraPendingAction === 'object' &&
          'status' in extraPendingAction
        ) {
          const nextAction = extraPendingAction as AiPendingActionCardAction
          setConfirmSnapshot(nextAction)
          if (nextAction.status === 'executing') {
            setPhase('confirming')
          }
        }
        setConfirmError(result.error)
      }
      await refresh()
    } finally {
      cancelInFlightRef.current = false
      setIsCancelling(false)
    }
  }, [pendingActionId, props.endpoint, refresh])

  // Treat any captured handler error as terminal too — the dispatcher
  // sometimes returns the action before the row has fully transitioned
  // out of `executing`, and we must never leave the spinner masking a
  // real failure. The MutationResultCard's failure path renders the
  // error envelope as long as `executionResult.error` is set.
  const isTerminal = isTerminalAction(action)

  const { handleKeyDown } = useAiShortcuts({
    onSubmit: () => {
      void handleConfirm()
    },
    onCancel: () => {
      void handleCancel()
    },
    enabled: phase === 'preview' && !isTerminal && !unavailable && !isConfirming && !isCancelling,
  })

  // Terminal — short-circuit into the result card.
  if (isTerminal && action) {
    return (
      <MutationResultCard
        componentId="mutation-result-card"
        pendingActionId={pendingActionId}
        initialAction={action}
        endpoint={props.endpoint}
      />
    )
  }

  // Confirming — flip to the spinner card. Propagate the confirmError so
  // the user sees the structured envelope even though the confirm call has
  // already resolved.
  if (phase === 'confirming') {
    return (
      <ConfirmationCard
        componentId="confirmation-card"
        pendingActionId={pendingActionId}
        initialAction={action ?? undefined}
        endpoint={props.endpoint}
        confirming={isConfirming}
        payload={{
          sideEffectsSummary: action?.sideEffectsSummary ?? null,
          pendingAction: action ?? undefined,
          confirmError: confirmError ?? undefined,
        }}
      />
    )
  }

  const batch = Array.isArray(action?.records) && action!.records!.length > 0 ? action!.records! : null
  const summary = batch ? summarizeBatch(batch) : null
  const hasReviewDetails = Boolean(batch) && !unavailable

  return (
    <section
      className="rounded-md border border-border bg-background p-4 text-sm outline-none"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      data-ai-mutation-preview
      data-ai-mutation-preview-mode={batch ? 'batch' : 'single'}
    >
      <header className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2">
          <ShieldAlert className="mt-0.5 size-4 text-status-warning-icon" aria-hidden />
          <div>
            <h4 className="text-sm font-semibold">
              {t(
                'ai_assistant.chat.mutation_cards.preview.title',
                'Review proposed changes',
              )}
            </h4>
            {action?.sideEffectsSummary ? (
              <p className="mt-1 text-sm text-muted-foreground">
                {action.sideEffectsSummary}
              </p>
            ) : null}
          </div>
        </div>
      </header>

      {unavailable ? null : (
        <div className="mt-3" data-ai-mutation-preview-body>
          {summary ? (
            <div
              className="rounded-md border border-border bg-muted/30 p-3 text-sm"
              data-ai-mutation-preview-batch-summary
            >
              <p className="font-medium">
                {t(
                  'ai_assistant.chat.mutation_cards.preview.batchSummary',
                  'Batch update',
                )}
                {': '}
                <span data-ai-mutation-preview-count>{summary.count}</span>{' '}
                <span>
                  {t(
                    'ai_assistant.chat.mutation_cards.preview.batchRecords',
                    'records',
                  )}
                </span>
              </p>
              {summary.labels.length > 0 ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {summary.labels.join(', ')}
                  {summary.count > summary.labels.length
                    ? ` +${summary.count - summary.labels.length}`
                    : ''}
                </p>
              ) : null}
            </div>
          ) : (
            <FieldDiffCard fieldDiff={action?.fieldDiff ?? null} />
          )}
        </div>
      )}

      {expanded && hasReviewDetails ? (
        <div className="mt-3 rounded-md border border-border bg-muted/20 p-3" data-ai-mutation-preview-details>
          <FieldDiffCard
            fieldDiff={action?.fieldDiff ?? null}
            records={action?.records ?? null}
          />
        </div>
      ) : null}

      {confirmError && !unavailable ? (
        <ConfirmationErrorAlert error={confirmError} records={action?.records ?? null} />
      ) : null}

      <div className="mt-3 flex items-center justify-between gap-2">
        {hasReviewDetails ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setExpanded((value) => !value)}
            data-ai-mutation-preview-review
          >
            <Eye className="size-4" aria-hidden />
            <span>
              {t(
                'ai_assistant.chat.mutation_cards.preview.reviewDetails',
                'Review details',
              )}
            </span>
            <ChevronDown
              className={`size-4 transition-transform ${expanded ? 'rotate-180' : ''}`}
              aria-hidden
            />
          </Button>
        ) : (
          <span aria-hidden />
        )}
        {unavailable ? (
          <p className="text-sm text-muted-foreground" data-ai-mutation-preview-unavailable>
            {t(
              'ai_assistant.chat.mutation_cards.preview.unavailable',
              'This proposal is not available. It may have been resolved or removed, or it was requested by someone else.',
            )}
          </p>
        ) : (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isConfirming || isCancelling}
              onClick={() => {
                void handleCancel()
              }}
              data-ai-mutation-preview-cancel
            >
              {t('ai_assistant.chat.mutation_cards.preview.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={isConfirming || isCancelling}
              onClick={() => {
                void handleConfirm()
              }}
              data-ai-mutation-preview-confirm
            >
              {t('ai_assistant.chat.mutation_cards.preview.confirm', 'Confirm')}
            </Button>
          </div>
        )}
      </div>
    </section>
  )
}

export default MutationPreviewCard
