'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import type { ActionDetail } from './types'

export function ReplyReview({ action, sending, onSend }: {
  action: ActionDetail
  sending: boolean
  onSend: (actionId: string) => void
}) {
  const t = useT()
  const { payload, metadata } = action
  const sent = Boolean(metadata?.replySentAt)
  const claimed = Boolean(metadata?.replySendClaimedAt)
  const age = Date.now() - Date.parse(String(metadata?.replySendStartedAt))
  const uncertain = claimed && (Boolean(metadata?.replySendUncertainAt) ||
    !(Date.now() - Date.parse(String(metadata?.replySendClaimedAt)) < 5 * 60_000))
  const canRetry = uncertain && metadata?.replySendKey && age >= 0 && age < 23 * 60 * 60_000
  const busy = sending || (claimed && !uncertain)

  return (
    <div className="mt-2 space-y-2 rounded-lg border p-3 text-sm break-words">
      <p><span className="text-muted-foreground">{t('inbox_ops.edit_dialog.to', 'To')} </span>{String(payload.to ?? '')}</p>
      <p className="font-medium">{String(payload.subject ?? '')}</p>
      <p className="max-h-80 overflow-y-auto whitespace-pre-wrap">{String(payload.body ?? '')}</p>
      {sent ? (
        <p role="status" className="text-status-success-text">{t('inbox_ops.reply.sent_success', 'Reply sent successfully')}</p>
      ) : uncertain && !canRetry ? (
        <p role="status" className="text-status-warning-text">{t('inbox_ops.reply.verify', 'Delivery is uncertain. Check the email provider before sending another reply.')}</p>
      ) : (
        <Button type="button" size="sm" variant="outline" className="h-11 md:h-9" disabled={busy} onClick={() => onSend(action.id)}>
          {busy ? t('inbox_ops.reply.sending', 'Sending...')
            : uncertain ? t('inbox_ops.reply.reconcile', 'Retry unconfirmed delivery')
              : t('inbox_ops.reply.send', 'Send Reply')}
        </Button>
      )}
    </div>
  )
}
