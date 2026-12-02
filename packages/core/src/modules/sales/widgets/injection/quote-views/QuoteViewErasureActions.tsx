"use client"

import * as React from 'react'
import { Trash2 } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { QuoteViewsDocumentKind } from './types'

const QUOTE_VIEWS_URL = '/api/sales/quote-views'

type ErasureContext = {
  formId: string
  resourceKind: string
  resourceId: string
  retryLastMutation: () => Promise<boolean>
}

export type QuoteViewErasureActionsProps = {
  kind: QuoteViewsDocumentKind
  documentId: string
  objectionCount: number
  hasVisits: boolean
  canErase: boolean
  canAllowAgain: boolean
  onChanged: () => void
}

export function QuoteViewErasureActions({
  kind,
  documentId,
  objectionCount,
  hasVisits,
  canErase,
  canAllowAgain,
  onChanged,
}: QuoteViewErasureActionsProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [pending, setPending] = React.useState<'erase' | 'allow' | null>(null)
  const contextId = `sales-quote-views-${kind}-${documentId}`
  const { runMutation, retryLastMutation } = useGuardedMutation<ErasureContext>({
    contextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const query = React.useMemo(
    () => new URLSearchParams({ documentKind: kind, documentId }).toString(),
    [documentId, kind],
  )

  const runDelete = React.useCallback(async (target: 'erase' | 'allow') => {
    const url = target === 'erase'
      ? `${QUOTE_VIEWS_URL}?${query}`
      : `${QUOTE_VIEWS_URL}/objections?${new URLSearchParams({ documentKind: 'quote', documentId }).toString()}`
    setPending(target)
    try {
      await runMutation({
        operation: () => apiCallOrThrow(url, { method: 'DELETE' }),
        context: {
          formId: contextId,
          resourceKind: kind === 'quote' ? 'sales.quote' : 'sales.order',
          resourceId: documentId,
          retryLastMutation,
        },
        mutationPayload: { documentKind: kind, documentId, action: target },
      })
      flash(
        target === 'erase'
          ? t('sales.quotes.views.erase.success', 'View data deleted.')
          : t('sales.quotes.views.allowAgain.success', 'Recording is allowed again for this quote.'),
        'success',
      )
      onChanged()
    } catch (err) {
      if (!surfaceRecordConflict(err, t)) {
        flash(
          target === 'erase'
            ? t('sales.quotes.views.erase.error', 'Failed to delete the view data.')
            : t('sales.quotes.views.allowAgain.error', 'Failed to allow recording again.'),
          'error',
        )
      }
    } finally {
      setPending(null)
    }
  }, [contextId, documentId, kind, onChanged, query, retryLastMutation, runMutation, t])

  const handleErase = React.useCallback(async () => {
    const confirmed = await confirm({
      title: t('sales.quotes.views.erase.title', 'Delete view data?'),
      text: t(
        'sales.quotes.views.erase.confirm',
        'All recorded visits of this document are deleted permanently. Use this to answer a customer request to erase their data. Stored objections are kept.',
      ),
      confirmText: t('sales.quotes.views.erase.button', 'Delete view data'),
      variant: 'destructive',
    })
    if (confirmed) await runDelete('erase')
  }, [confirm, runDelete, t])

  const handleAllowAgain = React.useCallback(async () => {
    const confirmed = await confirm({
      title: t('sales.quotes.views.allowAgain.title', 'Allow recording again?'),
      text: t(
        'sales.quotes.views.allowAgain.confirm',
        'Do this only when the customer asked for their visits to be recorded again. Their objection is removed and new visits are recorded according to the tracking mode.',
      ),
      confirmText: t('sales.quotes.views.allowAgain.button', 'Allow recording again'),
      variant: 'warning',
    })
    if (confirmed) await runDelete('allow')
  }, [confirm, runDelete, t])

  const showObjections = kind === 'quote' && objectionCount > 0

  return (
    <div className="space-y-3">
      {showObjections ? (
        <Alert
          status="information"
          action={canAllowAgain ? (
            <Button type="button" variant="outline" size="sm" onClick={() => void handleAllowAgain()} disabled={pending !== null}>
              {t('sales.quotes.views.allowAgain.button', 'Allow recording again')}
            </Button>
          ) : undefined}
        >
          {t('sales.quotes.views.objectionsStored', 'The customer objected to recording visits of this quote. New visits are not recorded.')}
        </Alert>
      ) : null}
      {canErase && hasVisits ? (
        <div className="flex justify-end">
          <Button type="button" variant="destructive-outline" size="sm" onClick={() => void handleErase()} disabled={pending !== null}>
            <Trash2 className="size-4" aria-hidden />
            {t('sales.quotes.views.erase.button', 'Delete view data')}
          </Button>
        </div>
      ) : null}
      {ConfirmDialogElement}
    </div>
  )
}

export default QuoteViewErasureActions
