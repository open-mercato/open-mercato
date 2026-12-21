"use client"

import * as React from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'

type BillingHeaderContext = {
  kind: 'invoice' | 'credit_memo'
  documentId: string
  canManage: boolean
  reload: () => void
}

function readContext(context: unknown): BillingHeaderContext | null {
  if (!context || typeof context !== 'object') return null
  const record = context as Record<string, unknown>
  if (record.kind !== 'invoice' && record.kind !== 'credit_memo') return null
  if (typeof record.documentId !== 'string') return null
  return {
    kind: record.kind,
    documentId: record.documentId,
    canManage: record.canManage === true,
    reload: typeof record.reload === 'function' ? (record.reload as () => void) : () => undefined,
  }
}

export default function BillingLedgerStatusWidget({ context }: InjectionWidgetComponentProps) {
  const t = useT()
  const header = readContext(context)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const handlePost = React.useCallback(async () => {
    if (!header) return
    const confirmed = await confirm({
      title: t('example.billingLedger.confirm.title', 'Post this document to the ledger?'),
      text: t('example.billingLedger.confirm.text', 'This example is not connected to a ledger, so nothing is posted.'),
      confirmText: t('example.billingLedger.action.post', 'Post to ledger'),
    })
    if (!confirmed) return
    flash(t('example.billingLedger.flash.notPosted', 'Example only: no ledger is connected, so nothing was posted.'), 'info')
    header.reload()
  }, [confirm, header, t])

  if (!header) return null

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3"
      data-testid="example-billing-ledger-status"
    >
      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium">{t('example.billingLedger.title', 'Ledger posting (example)')}</span>
        <span className="text-xs text-muted-foreground">
          {t('example.billingLedger.description', 'Injected by the example module into {spot}.', {
            spot: `detail:sales.${header.kind}:header`,
          })}
        </span>
      </div>
      <div className="flex items-center gap-3">
        <StatusBadge variant="warning" dot>{t('example.billingLedger.status.notPosted', 'Not posted')}</StatusBadge>
        <Button type="button" onClick={handlePost} disabled={!header.canManage} data-testid="example-billing-ledger-post">
          {t('example.billingLedger.action.post', 'Post to ledger')}
        </Button>
      </div>
      {ConfirmDialogElement}
    </div>
  )
}
