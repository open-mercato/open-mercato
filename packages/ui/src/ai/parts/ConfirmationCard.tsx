"use client"

import * as React from 'react'
import { Loader2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription, AlertTitle } from '../../primitives/alert'
import { Button } from '../../primitives/button'
import { Spinner } from '../../primitives/spinner'
import { useAiShortcuts } from '../useAiShortcuts'
import type { AiUiPartProps } from '../ui-part-registry'
import { cancelPendingAction } from './pending-action-api'
import { useAiPendingActionPolling } from './useAiPendingActionPolling'
import { MutationResultCard } from './MutationResultCard'
import type { AiPendingActionCardAction } from './types'

/**
 * Confirmation / in-flight card rendered after the user clicks `Confirm` on
 * the preview card. Shows a spinner + the side-effects summary while the
 * server runs the re-check contract and executes the wrapped tool.
 *
 * The user can race the confirm by clicking Cancel — but only while the
 * server has not yet flipped the row to `executing` and no parent-initiated
 * confirm request is currently in flight (`confirming`). The polling hook
 * drives the server-status disable logic.
 *
 * Surfaces structured error envelopes from the confirm route: 412
 * `stale_version` (records changed since preview) and 412 `schema_drift`
 * (tool input schema changed) render targeted alerts with the specific
 * recovery copy. Keyboard: `Escape` triggers Cancel only when Cancel is
 * enabled; `Cmd/Ctrl+Enter` is intentionally inert (the user already
 * confirmed).
 *
 * Terminal states flip this card into a {@link MutationResultCard} render
 * so the chat transcript does not need two separate cards for confirmed
 * vs pending.
 */
export interface ConfirmationCardPayload {
  sideEffectsSummary?: string | null
  pendingAction?: AiPendingActionCardAction
  confirmError?: {
    status: number
    code?: string
    message: string
    extra?: Record<string, unknown>
  }
}

export interface ConfirmationCardProps extends AiUiPartProps {
  /** Optional override for tests — bypasses the polling fetch. */
  initialAction?: AiPendingActionCardAction
  /** Endpoint override (tests). */
  endpoint?: string
  /** Optional cancel handler override (tests). */
  onCancel?: () => Promise<void> | void
  /** True while a parent card has a confirm request in flight for this action. */
  confirming?: boolean
}

export function ConfirmationCard(props: ConfirmationCardProps) {
  const t = useT()
  const pendingActionId = props.pendingActionId ?? ''
  const payload = (props.payload as ConfirmationCardPayload | undefined) ?? {}
  const injected = props.initialAction ?? payload.pendingAction ?? null

  const { action, status, refresh, unavailable } = useAiPendingActionPolling({
    pendingActionId,
    endpoint: props.endpoint,
    disabled: !pendingActionId,
  })

  const effectiveAction =
    action && action.status === 'pending' && injected && injected.status !== 'pending'
      ? injected
      : action ?? injected ?? null
  const effectiveStatus = effectiveAction?.status ?? status

  const [isCancelling, setIsCancelling] = React.useState(false)
  const cancelInFlightRef = React.useRef(false)
  const [localError, setLocalError] = React.useState<{
    code?: string
    message: string
    extra?: Record<string, unknown>
  } | null>(
    payload.confirmError
      ? { code: payload.confirmError.code, message: payload.confirmError.message, extra: payload.confirmError.extra }
      : null,
  )

  const isUnavailable = unavailable || localError?.code === 'pending_action_not_found'
  const isConfirming = Boolean(props.confirming)

  const canCancel =
    !isUnavailable &&
    !isCancelling &&
    !isConfirming &&
    (effectiveStatus === 'pending' || effectiveStatus === 'confirmed' || effectiveStatus == null)

  const handleCancel = React.useCallback(async () => {
    if (!canCancel || cancelInFlightRef.current) return
    if (props.onCancel) {
      cancelInFlightRef.current = true
      setIsCancelling(true)
      try {
        await props.onCancel()
      } finally {
        cancelInFlightRef.current = false
        setIsCancelling(false)
      }
      return
    }
    if (!pendingActionId) return
    cancelInFlightRef.current = true
    setIsCancelling(true)
    try {
      const result = await cancelPendingAction(pendingActionId, {
        endpoint: props.endpoint,
      })
      if (!result.ok) {
        setLocalError({
          code: result.error.code,
          message: result.error.message,
          extra: result.error.extra,
        })
      }
      await refresh()
    } finally {
      cancelInFlightRef.current = false
      setIsCancelling(false)
    }
  }, [canCancel, pendingActionId, props, refresh])

  const { handleKeyDown } = useAiShortcuts({
    onCancel: () => {
      void handleCancel()
    },
    enabled: canCancel,
  })

  // Terminal states — hand off to the result card renderer. Also short-
  // circuit when the dispatcher has already populated an
  // `executionResult.error`: the row may not have transitioned out of
  // `executing` in the latest polling snapshot, but the handler error is
  // authoritative, and leaving the spinner up while a known error is
  // available is exactly the "stalled at processing" symptom the user
  // reported. Surface the error card immediately.
  const executionError = effectiveAction?.executionResult?.error
  if (
    effectiveStatus === 'confirmed' ||
    effectiveStatus === 'failed' ||
    effectiveStatus === 'cancelled' ||
    effectiveStatus === 'expired' ||
    executionError
  ) {
    return (
      <MutationResultCard
        componentId="mutation-result-card"
        pendingActionId={pendingActionId}
        initialAction={effectiveAction ?? undefined}
        endpoint={props.endpoint}
      />
    )
  }

  const summary =
    effectiveAction?.sideEffectsSummary ??
    payload.sideEffectsSummary ??
    t(
      'ai_assistant.chat.mutation_cards.confirmation.defaultSummary',
      'Applying the requested changes...',
    )

  return (
    <section
      className="rounded-md border border-border bg-muted/30 p-4 text-sm outline-none"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      data-ai-confirmation-card
      data-ai-confirmation-status={isUnavailable ? 'unavailable' : effectiveStatus ?? 'pending'}
      aria-busy={!isUnavailable}
    >
      <div className="flex items-start gap-3">
        {isUnavailable ? null : <Spinner size="sm" className="mt-0.5" />}
        <div className="flex-1">
          <h4 className="text-sm font-semibold">
            {isUnavailable
              ? t(
                  'ai_assistant.chat.mutation_cards.confirmation.notFoundTitle',
                  'Proposal not available',
                )
              : t(
                  'ai_assistant.chat.mutation_cards.confirmation.title',
                  'Applying action...',
                )}
          </h4>
          <p className="mt-1 text-sm text-muted-foreground">
            {isUnavailable
              ? t(
                  'ai_assistant.chat.mutation_cards.preview.unavailable',
                  'This proposal is not available. It may have been resolved or removed, or it was requested by someone else.',
                )
              : summary}
          </p>
        </div>
      </div>

      {localError && !isUnavailable ? (
        <ConfirmationErrorAlert error={localError} records={effectiveAction?.records ?? null} />
      ) : null}

      {isUnavailable ? null : (
        <div className="mt-3 flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={(event) => {
              if (event.detail > 1 || !canCancel) return
              void handleCancel()
            }}
            disabled={!canCancel}
            data-ai-confirmation-cancel
          >
            {isCancelling ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : null}
            <span>
              {t('ai_assistant.chat.mutation_cards.confirmation.cancel', 'Cancel')}
            </span>
          </Button>
        </div>
      )}
    </section>
  )
}

function readStaleRecordIds(extra: Record<string, unknown> | undefined): string[] {
  if (!extra) return []
  const ids: string[] = []
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.length > 0 && !ids.includes(value)) ids.push(value)
  }
  if (Array.isArray(extra.failedRecords)) {
    for (const entry of extra.failedRecords) {
      push(entry && typeof entry === 'object' ? (entry as { recordId?: unknown }).recordId : null)
    }
  }
  if (Array.isArray(extra.staleRecords)) {
    for (const entry of extra.staleRecords) push(entry)
  }
  push(extra.recordId)
  return ids
}

export function ConfirmationErrorAlert({
  error,
  records,
}: {
  error: { code?: string; message: string; extra?: Record<string, unknown> }
  records?: AiPendingActionCardAction['records']
}) {
  const t = useT()
  const code = error.code ?? 'unknown'

  if (code === 'stale_version') {
    const labelById = new Map<string, string>()
    for (const record of records ?? []) {
      if (record?.recordId && record.label) labelById.set(record.recordId, record.label)
    }
    const staleRecordIds = readStaleRecordIds(error.extra)
    return (
      <Alert
        status="warning"
        className="mt-3"
        data-ai-confirmation-error="stale_version"
      >
        <AlertTitle>
          {t(
            'ai_assistant.chat.mutation_cards.confirmation.staleVersionTitle',
            'Re-propose required',
          )}
        </AlertTitle>
        <AlertDescription>
          <p>
            {t(
              'ai_assistant.chat.mutation_cards.confirmation.staleVersionBody',
              'One or more records changed since this preview was generated. Ask the assistant to re-propose the change.',
            )}
          </p>
          {staleRecordIds.length > 0 ? (
            <ul className="mt-2 list-disc pl-5 text-xs">
              {staleRecordIds.map((recordId) => {
                const label = labelById.get(recordId)
                return (
                  <li key={recordId} data-ai-confirmation-stale-record={recordId}>
                    {label ? <span className="mr-1">{label}</span> : null}
                    <span className="font-mono">{recordId}</span>
                  </li>
                )
              })}
            </ul>
          ) : null}
        </AlertDescription>
      </Alert>
    )
  }

  if (code === 'schema_drift') {
    return (
      <Alert
        status="warning"
        className="mt-3"
        data-ai-confirmation-error="schema_drift"
      >
        <AlertTitle>
          {t(
            'ai_assistant.chat.mutation_cards.confirmation.schemaDriftTitle',
            'Schema changed',
          )}
        </AlertTitle>
        <AlertDescription>
          {t(
            'ai_assistant.chat.mutation_cards.confirmation.schemaDriftBody',
            'The tool input or preview changed. Cancel this proposal, then ask the assistant to re-propose the change.',
          )}
        </AlertDescription>
      </Alert>
    )
  }

  if (code === 'tool_features_denied') {
    return (
      <Alert
        status="error"
        className="mt-3"
        data-ai-confirmation-error="tool_features_denied"
      >
        <AlertTitle>
          {t(
            'ai_assistant.chat.mutation_cards.confirmation.toolFeaturesDeniedTitle',
            'Permission required',
          )}
        </AlertTitle>
        <AlertDescription>
          {t(
            'ai_assistant.chat.mutation_cards.confirmation.toolFeaturesDeniedBody',
            'You no longer have the permissions this change needs. Ask an administrator for access, or cancel the proposal.',
          )}
        </AlertDescription>
      </Alert>
    )
  }

  if (code === 'invalid_status') {
    return (
      <Alert
        status="warning"
        className="mt-3"
        data-ai-confirmation-error="invalid_status"
      >
        <AlertTitle>
          {t(
            'ai_assistant.chat.mutation_cards.confirmation.invalidStatusTitle',
            'Action already resolved',
          )}
        </AlertTitle>
        <AlertDescription>
          {t(
            'ai_assistant.chat.mutation_cards.confirmation.invalidStatusBody',
            'This action has already been confirmed, cancelled, or executed.',
          )}
        </AlertDescription>
      </Alert>
    )
  }

  return (
    <Alert status="error" className="mt-3" data-ai-confirmation-error={code}>
      <AlertTitle>
        {t('ai_assistant.chat.mutation_cards.confirmation.errorTitle', 'Confirm failed')}
      </AlertTitle>
      <AlertDescription>
        <span className="mr-2 font-mono text-xs">{code}</span>
        <span>{error.message}</span>
      </AlertDescription>
    </Alert>
  )
}

export default ConfirmationCard
