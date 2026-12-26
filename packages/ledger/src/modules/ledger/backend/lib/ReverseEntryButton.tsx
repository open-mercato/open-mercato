'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { RotateCcw } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import {
  isModuleSourcedEntry,
  mapReverseResponse,
  type ReverseDisabledReason,
  type ReverseFailureMessage,
  type ReversibleEntry,
} from './reverseEntryAction'

export type ReverseEntryButtonProps = {
  entry: ReversibleEntry & { id: string; sequenceNumber: number }
  disabledReason: ReverseDisabledReason | null
  reversalSequenceNumber?: number | null
}

const MUTATION_CONTEXT_ID = 'ledger-journal-entry-detail:reverse'

function failureText(message: ReverseFailureMessage, t: TranslateFn): string {
  switch (message) {
    case 'cannot_reverse_reversal':
      return t('ledger.journal_entries.reverse.messages.cannotReverseReversal', 'This is a reversal entry; it cannot be reversed.')
    case 'fiscal_period_locked':
      return t('ledger.journal_entries.reverse.messages.fiscalPeriodLocked', 'The fiscal period that covers today is locked. Unlock it before reversing this entry.')
    case 'no_fiscal_period':
      return t('ledger.journal_entries.reverse.messages.noFiscalPeriod', 'No fiscal period covers today. Create one before reversing this entry.')
    case 'reversal_date_before_original':
      return t(
        'ledger.journal_entries.reverse.messages.dateBeforeOriginal',
        'The reversal would be dated before this entry. The ledger counts days in UTC, so shortly after midnight it can still be the previous day. Try again later.',
      )
    case 'journal_entry_not_found':
      return t('ledger.journal_entries.reverse.messages.notFound', 'This journal entry was not found in the selected organization.')
    case 'organization_required':
      return t('ledger.journal_entries.reverse.messages.organizationRequired', 'Select one organization to reverse this entry.')
    case 'forbidden':
      return t('ledger.journal_entries.reverse.messages.forbidden', 'You do not have permission to reverse journal entries.')
    default:
      return t('ledger.journal_entries.reverse.messages.generic', 'Could not reverse this entry.')
  }
}

function disabledHint(reason: ReverseDisabledReason, reversalSequenceNumber: number | null | undefined, t: TranslateFn): string {
  switch (reason) {
    case 'is_reversal':
      return t('ledger.journal_entries.reverse.messages.cannotReverseReversal', 'This is a reversal entry; it cannot be reversed.')
    case 'already_reversed':
      return typeof reversalSequenceNumber === 'number'
        ? t('ledger.journal_entries.reverse.hints.alreadyReversedBy', 'Already reversed by entry #{{number}}.', { number: reversalSequenceNumber })
        : t('ledger.journal_entries.reverse.hints.alreadyReversed', 'This entry has already been reversed.')
    case 'organization_required':
      return t('ledger.journal_entries.reverse.messages.organizationRequired', 'Select one organization to reverse this entry.')
    case 'other_organization':
      return t('ledger.journal_entries.reverse.hints.otherOrganization', 'This entry belongs to another organization. Select its organization to reverse it.')
    default:
      return ''
  }
}

export function ReverseEntryButton({ entry, disabledReason, reversalSequenceNumber }: ReverseEntryButtonProps) {
  const t = useT()
  const router = useRouter()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: MUTATION_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const inFlight = React.useRef(false)
  const [submitting, setSubmitting] = React.useState(false)
  const hintId = `journal-entry-reverse-hint-${entry.id}`

  const handleClick = React.useCallback(async () => {
    if (inFlight.current) return
    inFlight.current = true
    setSubmitting(true)
    try {
      const text = t(
        'ledger.journal_entries.reverse.confirm.text',
        'A reversal entry dated today will be posted with every line of this entry inverted. This entry stays unchanged.',
      )
      const warning = isModuleSourcedEntry(entry)
        ? t(
          'ledger.journal_entries.reverse.confirm.sourceDocumentWarning',
          'The reversal does not change the status of the source document (e.g. the invoice stays posted).',
        )
        : null
      const confirmed = await confirm({
        title: t('ledger.journal_entries.reverse.confirm.title', 'Reverse entry #{{number}}?', { number: entry.sequenceNumber }),
        text: warning ? `${text} ${warning}` : text,
        confirmText: t('ledger.journal_entries.reverse.confirm.confirm', 'Reverse'),
        variant: warning ? 'warning' : 'default',
      })
      if (!confirmed) return

      const call = await runMutation({
        operation: () => apiCall<Record<string, unknown>>(
          `/api/ledger/journal-entries/${encodeURIComponent(entry.id)}/reverse`,
          { method: 'POST' },
          { fallback: null },
        ),
        context: {
          formId: MUTATION_CONTEXT_ID,
          resourceKind: 'ledger.journal_entry',
          resourceId: entry.id,
          retryLastMutation,
        },
        mutationPayload: { id: entry.id, action: 'reverse' },
      })
      const outcome = mapReverseResponse(call.status, (call.result as Record<string, unknown> | null) ?? null)
      if (outcome.kind === 'navigate') {
        flash(
          outcome.existing
            ? t('ledger.journal_entries.reverse.flash.alreadyReversed', 'This entry was already reversed. Showing the existing reversal.')
            : t('ledger.journal_entries.reverse.flash.success', 'Reversal posted.'),
          outcome.existing ? 'info' : 'success',
        )
        router.push(`/backend/ledger/journal-entries/${encodeURIComponent(outcome.entryId)}`)
        return
      }
      flash(failureText(outcome.message, t), 'error')
    } catch {
      flash(failureText('generic', t), 'error')
    } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }, [confirm, entry, retryLastMutation, router, runMutation, t])

  const hint = disabledReason ? disabledHint(disabledReason, reversalSequenceNumber, t) : null

  return (
    <div className="flex flex-col items-start gap-1" data-testid="journal-entry-reverse">
      <Button
        type="button"
        variant="outline"
        onClick={handleClick}
        disabled={Boolean(disabledReason) || submitting}
        aria-describedby={hint ? hintId : undefined}
        aria-busy={submitting}
        data-testid="journal-entry-reverse-button"
      >
        {submitting ? <Spinner size="sm" /> : <RotateCcw className="size-4" aria-hidden="true" />}
        {t('ledger.journal_entries.reverse.action', 'Reverse')}
      </Button>
      {hint ? (
        <p id={hintId} className="text-xs text-muted-foreground" data-testid="journal-entry-reverse-hint">
          {hint}
        </p>
      ) : null}
      {ConfirmDialogElement}
    </div>
  )
}
