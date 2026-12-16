"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { TagInput } from '@open-mercato/ui/primitives/tag-input'
import { QUOTE_SEND_CC_LIMIT } from '../../data/validators'
import { commitPendingCc, isQuoteCcAddress } from '../../lib/quoteSendCc'

const QUOTE_CC_SEPARATOR = /[,;]/

type QuoteSendDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialCc: string[]
  contactEmail: string | null
  sending: boolean
  validForDays: number
  defaultQuoteValidityDays: number
  setValidForDays: (days: number) => void
  onSend: (cc: string[]) => Promise<void>
}

export function QuoteSendDialog(props: QuoteSendDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent>
        <QuoteSendFields {...props} />
      </DialogContent>
    </Dialog>
  )
}

function QuoteSendFields({ initialCc, contactEmail, sending, validForDays, defaultQuoteValidityDays, setValidForDays, onOpenChange: setSendOpen, onSend }: QuoteSendDialogProps) {
  const t = useT()
  const [sendCc, setSendCc] = React.useState(initialCc)
  const [sendCcDraft, setSendCcDraft] = React.useState('')
  const [sendCcError, setSendCcError] = React.useState<string | null>(null)
  const sendCcFieldId = React.useId()

  const handleSendQuote = async () => {
    if (sending) return
    const committedCc = commitPendingCc(sendCc, sendCcDraft)
    if (!committedCc.ok) {
      setSendCcError(
        committedCc.reason === 'limit'
          ? t('sales.quotes.send.ccLimit', 'You can send copies to up to {limit} addresses', { limit: QUOTE_SEND_CC_LIMIT })
          : t('sales.quotes.send.ccInvalid', 'Enter a valid e-mail address'),
      )
      return
    }
    setSendCc(committedCc.cc)
    setSendCcDraft('')
    setSendCcError(null)
    await onSend(committedCc.cc)
  }

  return (
    <div
      className="contents"
      onKeyDownCapture={(event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault()
          event.stopPropagation()
          if (!sending) void handleSendQuote()
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          setSendOpen(false)
        }
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('sales.quotes.send.title', 'Send quote to customer')}</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {t('sales.quotes.send.description', 'Email will be sent to:')} {contactEmail ?? t('sales.quotes.send.noEmail', 'No email')}
          <span className="mt-1 block">
            {t('sales.quotes.send.ccHint', 'Each copy is sent as a separate email. Only the main recipient gets the link to accept the quote.')}
          </span>
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        <Label htmlFor={sendCcFieldId}>{t('sales.quotes.send.cc', 'Send a copy to')}</Label>
        <TagInput
          id={sendCcFieldId}
          value={sendCc}
          onChange={(next) => {
            setSendCc(next)
            setSendCcError(null)
          }}
          inputValue={sendCcDraft}
          onInputValueChange={(text) => {
            setSendCcDraft(text)
            setSendCcError(null)
          }}
          maxTags={QUOTE_SEND_CC_LIMIT}
          separator={QUOTE_CC_SEPARATOR}
          disabled={sending}
          className={sendCcError ? '[&>[data-slot=tag-input-error]]:hidden' : undefined}
          aria-invalid={sendCcError ? true : undefined}
          placeholder={t('sales.quotes.send.ccPlaceholder', 'Add an e-mail and press Enter')}
          validate={(tag) => (isQuoteCcAddress(tag) ? true : t('sales.quotes.send.ccInvalid', 'Enter a valid e-mail address'))}
          removeTagLabel={(tag) => t('sales.quotes.send.ccRemove', 'Remove {email}', { email: tag })}
        />
        <p className="text-xs text-muted-foreground empty:sr-only" role="status">
          {sendCc.length >= QUOTE_SEND_CC_LIMIT && !sendCcError
            ? t('sales.quotes.send.ccLimit', 'You can send copies to up to {limit} addresses', { limit: QUOTE_SEND_CC_LIMIT })
            : null}
        </p>
        {sendCcError ? (
          <p className="text-xs text-status-error-text" role="alert">
            {sendCcError}
          </p>
        ) : null}
      </div>
      <div className="space-y-2">
        <label htmlFor="sales-quote-send-valid-for-days" className="text-sm font-medium">{t('sales.quotes.send.validForDays', 'Valid for (days)')}</label>
        <Input
          type="number"
          min={1}
          max={365}
          id="sales-quote-send-valid-for-days"
          value={validForDays}
          onChange={(event) => setValidForDays(Number(event.target.value || defaultQuoteValidityDays))}
          disabled={sending}
        />
      </div>
      <DialogFooter>
        <Button type="button" variant="secondary" onClick={() => setSendOpen(false)} disabled={sending}>
          {t('sales.quotes.send.cancel', 'Cancel')}
        </Button>
        <Button type="button" onClick={() => void handleSendQuote()} disabled={sending || !contactEmail}>
          {sending ? <Spinner className="mr-2 h-4 w-4 animate-spin" /> : null}
          {t('sales.quotes.send.submit', 'Send quote')}
        </Button>
      </DialogFooter>
    </div>
  )
}
