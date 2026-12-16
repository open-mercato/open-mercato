"use client"

import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { DatePicker } from '@open-mercato/ui/primitives/date-picker'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { RadioGroup } from '@open-mercato/ui/primitives/radio'
import { RadioField } from '@open-mercato/ui/primitives/radio-field'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { isIsoDate, localToday, type SalesRecurringCancelSettlement } from '../../../lib/recurrence'
import { formatRecurrenceDate } from '../../../lib/recurrenceLabel'
import { formatPriceWithCurrency } from '../../../components/PriceWithCurrency'
import { isRecurringSettlement, resolveRecurringSettlementOptions } from '../../../components/RecurringOrderSettings'
import type { useSalesDocumentMutation } from '../../../components/documents/useSalesDocumentMutation'
import {
  formatPeriodRange,
  lastServedDay,
  readErrorDetails,
  resolvePeriodBounds,
  translateRecurringError,
  type CancelPreview,
  type RecurrenceDetail,
} from './recurrenceDetail'

const PREVIEW_DEBOUNCE_MS = 300

type CancelResponse = { status?: string; cancelEffectiveOn?: string | null }

export type CancelRecurrenceDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  orderId: string
  detail: RecurrenceDetail
  runDocumentMutation: ReturnType<typeof useSalesDocumentMutation>
  onCancelled: () => void
  onStale: () => Promise<void>
}

function createIdempotencyKey(): string {
  const cryptoRef = typeof globalThis !== 'undefined'
    ? (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
    : undefined
  if (cryptoRef && typeof cryptoRef.randomUUID === 'function') return cryptoRef.randomUUID()
  return `recurring-cancel:${Date.now()}:${Math.random().toString(36).slice(2)}`
}

function toLocalDate(value: string): Date | null {
  if (!isIsoDate(value)) return null
  const [year, month, day] = value.split('-').map(Number)
  return new Date(year, month - 1, day)
}

function cancelUrl(orderId: string, suffix = ''): string {
  return `/api/sales/orders/${encodeURIComponent(orderId)}/recurrence/cancel${suffix}`
}

export function CancelRecurrenceDialog({ open, onOpenChange, ...formProps }: CancelRecurrenceDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? <CancelRecurrenceForm {...formProps} onClose={() => onOpenChange(false)} /> : null}
    </Dialog>
  )
}

type CancelRecurrenceFormProps = Omit<CancelRecurrenceDialogProps, 'open' | 'onOpenChange'> & { onClose: () => void }

function CancelRecurrenceForm({ orderId, detail, runDocumentMutation, onCancelled, onStale, onClose }: CancelRecurrenceFormProps) {
  const t = useT()
  const locale = useLocale()
  const [idempotencyKey] = React.useState(createIdempotencyKey)
  const [effectiveOn, setEffectiveOn] = React.useState(() => localToday())
  const [settlement, setSettlement] = React.useState<SalesRecurringCancelSettlement | null>(null)
  const settlementTouchedRef = React.useRef(false)
  const [preview, setPreview] = React.useState<CancelPreview | null>(null)
  const [previewLoading, setPreviewLoading] = React.useState(false)
  const [previewError, setPreviewError] = React.useState<string | null>(null)
  const [submitError, setSubmitError] = React.useState<string | null>(null)
  const [staleNotice, setStaleNotice] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const scheduleVersion = detail.recurrence.scheduleVersion
  const settlementOptions = React.useMemo(() => resolveRecurringSettlementOptions(t), [t])
  const effectiveOnValid = isIsoDate(effectiveOn)

  React.useEffect(() => {
    let active = true
    apiCall<{ cancelSettlement?: unknown }>('/api/sales/settings/recurring')
      .then((call) => {
        if (!active || settlementTouchedRef.current) return
        const value = call.ok ? call.result?.cancelSettlement : null
        setSettlement(isRecurringSettlement(value) ? value : 'keep')
      })
      .catch(() => {
        if (active && !settlementTouchedRef.current) setSettlement('keep')
      })
    return () => { active = false }
  }, [])

  React.useEffect(() => {
    if (!settlement) return
    if (!effectiveOnValid) {
      setPreview(null)
      setPreviewLoading(false)
      setPreviewError(t('sales.recurring.errors.invalidEffectiveOn', 'Enter a valid effective date.'))
      return
    }
    let active = true
    setPreviewLoading(true)
    const timer = setTimeout(() => {
      apiCall<CancelPreview>(cancelUrl(orderId, '/preview'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ effectiveOn, settlement }),
      })
        .then((call) => {
          if (!active) return
          if (call.ok && call.result) {
            setPreview(call.result)
            setPreviewError(null)
          } else {
            setPreview(null)
            setPreviewError(translateRecurringError(readErrorDetails(call.result, call.status), t))
          }
        })
        .catch((error: unknown) => {
          if (!active) return
          setPreview(null)
          setPreviewError(translateRecurringError(readErrorDetails(error), t))
        })
        .finally(() => {
          if (active) setPreviewLoading(false)
        })
    }, PREVIEW_DEBOUNCE_MS)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [effectiveOn, effectiveOnValid, orderId, scheduleVersion, settlement, t])

  const canSubmit = Boolean(settlement) && effectiveOnValid && !submitting

  const submit = React.useCallback(async () => {
    if (!settlement || !effectiveOnValid || submitting) return
    setSubmitting(true)
    setSubmitError(null)
    const payload = { effectiveOn, settlement, idempotencyKey, scheduleVersion }
    try {
      const call = await runDocumentMutation(
        () =>
          apiCallOrThrow<CancelResponse>(
            cancelUrl(orderId),
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            },
            { errorMessage: t('sales.recurring.cancel.error', 'Failed to cancel the recurring order.') },
          ),
        payload,
      )
      const endDay = call.result?.status === 'cancelling' ? lastServedDay(call.result.cancelEffectiveOn ?? effectiveOn) : null
      flash(
        endDay
          ? t('sales.recurring.cancel.scheduled', 'Cancellation scheduled. Billing ends on {date}.', { date: formatRecurrenceDate(endDay, locale) })
          : t('sales.recurring.cancel.success', 'Recurring order cancelled.'),
        'success',
      )
      onCancelled()
    } catch (error) {
      const details = readErrorDetails(error)
      if (details.code === 'recurring_order_stale') {
        setStaleNotice(true)
        await onStale()
      } else {
        setSubmitError(translateRecurringError(details, t))
      }
    } finally {
      setSubmitting(false)
    }
  }, [effectiveOn, effectiveOnValid, idempotencyKey, locale, onCancelled, onStale, orderId, runDocumentMutation, scheduleVersion, settlement, submitting, t])

  const handleKeyDown = useDialogKeyHandler({ onConfirm: () => { void submit() }, disabled: !canSubmit })

  const periodLabel = (periodIndex: number) => {
    const bounds = resolvePeriodBounds(detail, periodIndex, preview)
    return bounds
      ? formatPeriodRange(bounds.start, bounds.end, t, locale)
      : t('sales.recurring.periods.indexFallback', 'period {index}', { index: periodIndex + 1 })
  }

  const previewSentences: Array<{ key: string; text: string }> = []
  if (preview) {
    preview.creditMemos.forEach((memo) => {
      previewSentences.push({
        key: `credit-${memo.invoiceId}`,
        text: t('sales.recurring.cancel.preview.credit', 'Credit {amount} on {invoice}', {
          amount: formatPriceWithCurrency(memo.total.amount, memo.total.currencyCode, '—', locale),
          invoice: memo.invoiceNumber ?? t('sales.recurring.periods.invoiceFallback', 'the issued invoice'),
        }),
      })
    })
    if (preview.prorateNextInvoice) {
      const prorated = preview.prorateNextInvoice
      const ratio = preview.finalPeriod && preview.finalPeriod.periodIndex === prorated.periodIndex
        ? `${preview.finalPeriod.daysUsed}/${preview.finalPeriod.daysInPeriod}`
        : `${Math.round(Number(prorated.factor) * 100)}%`
      previewSentences.push({
        key: `prorate-${prorated.periodIndex}`,
        text: t('sales.recurring.cancel.preview.prorate', 'The invoice for {period} will be prorated ({ratio})', {
          period: periodLabel(prorated.periodIndex),
          ratio,
        }),
      })
    }
    preview.skipPeriods.forEach((periodIndex) => {
      previewSentences.push({
        key: `skip-${periodIndex}`,
        text: t('sales.recurring.cancel.preview.skip', 'The invoice for {period} will not be issued', { period: periodLabel(periodIndex) }),
      })
    })
    if (!preview.creditMemos.length) {
      previewSentences.push({ key: 'no-credit', text: t('sales.recurring.cancel.preview.noCredit', 'No credit memo will be issued.') })
    }
    const endDay = lastServedDay(preview.effectiveOn)
    previewSentences.push(
      preview.resultingStatus === 'cancelling' && endDay
        ? { key: 'status', text: t('sales.recurring.cancel.preview.billingEnds', 'Billing ends on {date}', { date: formatRecurrenceDate(endDay, locale) }) }
        : { key: 'status', text: t('sales.recurring.cancel.preview.billingStops', 'Billing stops now') },
    )
  }

  return (
    <DialogContent
      className="sm:max-w-xl"
      onKeyDown={handleKeyDown}
      onInteractOutside={(event) => {
        const target = event.detail.originalEvent.target as HTMLElement | null
        if (target?.closest('[data-radix-popper-content-wrapper]')) event.preventDefault()
      }}
      data-testid="sales-recurrence-cancel-dialog"
    >
      <DialogHeader>
        <DialogTitle>{t('sales.recurring.cancel.title', 'Cancel recurring order')}</DialogTitle>
        <DialogDescription>
          {t('sales.recurring.cancel.description', 'Stop billing this order from a date you choose. Issued invoices are settled with credit memos.')}
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-4">
        {staleNotice ? (
          <Alert status="warning" data-testid="sales-recurrence-cancel-stale">
            <AlertDescription>
              {t('sales.recurring.cancel.staleNotice', 'The recurring schedule changed while this dialog was open. The preview has been refreshed. Review it and confirm again.')}
            </AlertDescription>
          </Alert>
        ) : null}
        <div data-testid="sales-recurrence-cancel-effective-on">
          <FormField
            label={t('sales.recurring.cancel.effectiveOn', 'Effective date')}
            description={t('sales.recurring.cancel.effectiveOnHelp', 'The first day the customer is no longer served. Billing covers every day before it. Past and future dates are allowed.')}
          >
            <DatePicker
              value={toLocalDate(effectiveOn)}
              onChange={(date) => {
                if (date) setEffectiveOn(localToday(date))
              }}
              footer="none"
            />
          </FormField>
        </div>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">{t('sales.recurring.cancel.settlement', 'Settlement of the final period')}</legend>
          <RadioGroup
            value={settlement ?? undefined}
            onValueChange={(value) => {
              if (!isRecurringSettlement(value)) return
              settlementTouchedRef.current = true
              setSettlement(value)
            }}
            data-testid="sales-recurrence-cancel-settlement"
          >
            {settlementOptions.map((option) => (
              <RadioField
                key={option.value}
                value={option.value}
                label={option.label}
                description={option.description}
                data-testid={`sales-recurrence-cancel-settlement-${option.value}`}
              />
            ))}
          </RadioGroup>
        </fieldset>
        <section aria-live="polite" className="space-y-2 rounded-md border border-border bg-muted/30 p-3" data-testid="sales-recurrence-cancel-preview">
          <h3 className="text-sm font-medium">{t('sales.recurring.cancel.previewTitle', 'What happens')}</h3>
          {previewLoading || (!settlement && !previewError) ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner size="sm" />
              <span>{t('sales.recurring.cancel.previewLoading', 'Calculating…')}</span>
            </div>
          ) : previewError ? (
            <Alert status="error" data-testid="sales-recurrence-cancel-preview-error">
              <AlertDescription>{previewError}</AlertDescription>
            </Alert>
          ) : (
            <ul className="list-disc space-y-1 pl-5 text-sm">
              {previewSentences.map((sentence) => (
                <li key={sentence.key}>{sentence.text}</li>
              ))}
            </ul>
          )}
        </section>
        {submitError ? (
          <Alert status="error" data-testid="sales-recurrence-cancel-error">
            <AlertDescription>{submitError}</AlertDescription>
          </Alert>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
          {t('sales.recurring.cancel.back', 'Back')}
        </Button>
        <Button
          type="button"
          variant="destructive-solid"
          onClick={() => { void submit() }}
          disabled={!canSubmit}
          data-testid="sales-recurrence-cancel-confirm"
        >
          {submitting ? <Spinner size="sm" /> : null}
          {t('sales.recurring.cancel.confirm', 'Cancel recurring order')}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}
