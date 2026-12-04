'use client'

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Input } from '@open-mercato/ui/primitives/input'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { useT } from '@open-mercato/shared/lib/i18n/context'

type ShortPickTarget = {
  id: string
  quantityRequested: string | number | null | undefined
}

type ShortPickDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  task: ShortPickTarget | null
  onSubmit: (quantityPicked: string, reason: string) => Promise<boolean>
}

function requestedNumber(value: string | number | null | undefined): number | null {
  const parsed = typeof value === 'number' ? value : Number(value ?? '')
  return Number.isFinite(parsed) ? parsed : null
}

export function ShortPickDialog({ open, onOpenChange, task, onSubmit }: ShortPickDialogProps) {
  const t = useT()
  const [quantity, setQuantity] = React.useState('')
  const [reason, setReason] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const [submitting, setSubmitting] = React.useState(false)

  React.useEffect(() => {
    if (!open) return
    setQuantity('')
    setReason('')
    setError(null)
    setSubmitting(false)
  }, [open, task?.id])

  const closeDialog = React.useCallback(() => {
    if (submitting) return
    onOpenChange(false)
  }, [onOpenChange, submitting])

  const handleSubmit = React.useCallback(async () => {
    const trimmed = quantity.trim()
    const parsed = Number(trimmed)
    const requested = requestedNumber(task?.quantityRequested)
    const outOfRange =
      trimmed.length === 0 ||
      !Number.isFinite(parsed) ||
      parsed < 0 ||
      (requested != null && parsed >= requested)
    if (outOfRange) {
      setError(
        t(
          'wms.backend.picking.short.errors.quantity',
          'Short quantity must be zero or more and less than the requested quantity.',
        ),
      )
      return
    }
    setError(null)
    setSubmitting(true)
    try {
      const saved = await onSubmit(quantity.trim(), reason.trim())
      if (saved) onOpenChange(false)
    } finally {
      setSubmitting(false)
    }
  }, [onOpenChange, onSubmit, quantity, reason, t, task?.quantityRequested])

  const handleDialogKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeDialog()
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        if (!submitting) void handleSubmit()
      }
    },
    [closeDialog, handleSubmit, submitting],
  )

  if (!task) return null

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : closeDialog())}>
      <DialogContent className="max-w-lg gap-0 overflow-hidden p-0" onKeyDown={handleDialogKeyDown}>
        <div className="border-b px-6 py-4 pr-12">
          <DialogHeader className="space-y-1 text-left">
            <DialogTitle>{t('wms.backend.picking.short.dialog.title', 'Short pick')}</DialogTitle>
            <DialogDescription>
              {t(
                'wms.backend.picking.short.dialog.description',
                'Record the quantity that was picked. The remainder stays reserved on the source unless the order is cancelled.',
              )}
            </DialogDescription>
          </DialogHeader>
        </div>
        <div className="space-y-4 px-6 py-4">
          <FormField
            label={t('wms.backend.picking.short.dialog.quantity', 'Quantity picked')}
            error={error ?? undefined}
            required
          >
            <Input
              value={quantity}
              inputMode="decimal"
              onChange={(event) => setQuantity(event.target.value)}
            />
          </FormField>
          <FormField label={t('wms.backend.picking.short.dialog.reason', 'Reason')}>
            <Input value={reason} onChange={(event) => setReason(event.target.value)} />
          </FormField>
        </div>
        <DialogFooter bordered={false} className="border-t px-6 py-4 sm:justify-between">
          <p className="hidden text-xs text-muted-foreground sm:inline-flex sm:items-center sm:gap-1.5">
            <KbdShortcut keys={['⌘', 'Enter']} />
            <span>/</span>
            <KbdShortcut keys={['Ctrl', 'Enter']} />
          </p>
          <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row">
            <Button type="button" variant="outline" onClick={closeDialog} disabled={submitting}>
              {t('wms.backend.picking.short.dialog.cancel', 'Cancel')}
            </Button>
            <Button type="button" onClick={() => void handleSubmit()} disabled={submitting}>
              {t('wms.backend.picking.short.dialog.submit', 'Short pick')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
