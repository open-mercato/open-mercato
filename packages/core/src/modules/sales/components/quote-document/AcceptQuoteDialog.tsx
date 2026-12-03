"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export type AcceptQuoteDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
  quoteNumber: string
  accepting?: boolean
  error?: string | null
}

export function AcceptQuoteDialog({ open, onOpenChange, onConfirm, quoteNumber, accepting = false, error = null }: AcceptQuoteDialogProps) {
  const t = useT()

  const handleOpenChange = React.useCallback((next: boolean) => {
    if (!next && accepting) return
    onOpenChange(next)
  }, [accepting, onOpenChange])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
    event.preventDefault()
    if (accepting) return
    onConfirm()
  }, [accepting, onConfirm])

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent onKeyDown={handleKeyDown} data-accept-quote-dialog="">
        <DialogHeader>
          <DialogTitle>{t('sales.portal.quotes.accept.title', 'Accept quote {{number}}?', { number: quoteNumber })}</DialogTitle>
          <DialogDescription>
            {t('sales.portal.quotes.accept.description', 'Accepting creates an order from this quote. This cannot be undone from the portal.')}
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p className="text-sm text-status-error-text" role="alert">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => handleOpenChange(false)} disabled={accepting}>
            {t('sales.portal.quotes.accept.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={onConfirm} disabled={accepting}>
            {accepting ? <Spinner className="size-4 animate-spin" /> : null}
            {t('sales.portal.quotes.accept.confirm', 'Accept quote')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default AcceptQuoteDialog
