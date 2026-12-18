'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@open-mercato/ui/primitives/dialog'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Input } from '@open-mercato/ui/primitives/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import type { BillingComparisonPreview, BillingComparisonResponse } from '../../api/billing-comparison/route'
import { billingComparisonLineLimit, signedBillingTermsSchema, type BillingDifference } from '../../lib/billingComparison'
import { SALES_RECURRENCE_FREQUENCIES, type SalesRecurrenceFrequency } from '../../lib/recurrence'
import { formatRecurrenceFrequency } from '../../lib/recurrenceLabel'
import { createRecurrenceDraft, RecurrenceFields, resolveRecurrenceDraft } from './RecurrenceFields'

type Line = { key: number; lineNumber: string; name: string; quantity: string; quantityUnit: string; unitPrice: string; discount: string }

function newLine(key: number): Line {
  return { key, lineNumber: '', name: '', quantity: '', quantityUnit: '', unitPrice: '', discount: '' }
}

function ComparisonForm({ orderId, onClose }: { orderId: string; onClose: () => void }) {
  const t = useT()
  const nextRow = React.useRef(1)
  const request = React.useRef<AbortController | null>(null)
  const [currency, setCurrency] = React.useState('')
  const [discount, setDiscount] = React.useState('')
  const [recurrence, setRecurrence] = React.useState(() => createRecurrenceDraft())
  const [lines, setLines] = React.useState(() => [newLine(0)])
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [result, setResult] = React.useState<BillingComparisonResponse | null>(null)
  const [preview, setPreview] = React.useState<BillingComparisonPreview | 'loading' | 'error'>('loading')

  React.useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const params = new URLSearchParams({ orderId })
        const response = await apiCall<BillingComparisonPreview>(`/api/sales/billing-comparison?${params}`, {
          signal: controller.signal,
        })
        if (!controller.signal.aborted) setPreview(response.ok && response.result ? response.result : 'error')
      } catch {
        if (!controller.signal.aborted) setPreview('error')
      }
    }
    void load()
    return () => controller.abort()
  }, [orderId])

  React.useEffect(() => () => request.current?.abort(), [])
  const change = () => { setResult(null); setError(null) }

  async function compare(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (request.current) return

    setResult(null)
    const schedule = resolveRecurrenceDraft(recurrence)
    const money = (amount: string) => ({ amount, currencyCode: currency })
    const signed = signedBillingTermsSchema.safeParse({
      currencyCode: currency,
      discountTotal: money(discount),
      recurrence: schedule.ok && schedule.recurrence ? {
        ...schedule.recurrence,
        anchorDay: schedule.recurrence.anchorDay ?? null,
        periodCount: schedule.recurrence.periodCount ?? null,
      } : null,
      lines: lines.map((line) => ({
        lineNumber: Number(line.lineNumber),
        name: line.name,
        quantity: line.quantity,
        quantityUnit: line.quantityUnit,
        unitPrice: money(line.unitPrice),
        discount: money(line.discount),
      })),
    })
    if (!signed.success || !schedule.ok) {
      setError(t('sales.billingComparison.invalid'))
      return
    }

    const controller = new AbortController()
    request.current = controller
    setError(null)
    setPending(true)
    try {
      const response = await apiCall<BillingComparisonResponse | { code: string }>('/api/sales/billing-comparison', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, signed: signed.data }),
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (response.ok && response.result && 'status' in response.result) {
        setResult(response.result)
      } else {
        setError(response.status === 422 ? t('sales.billingComparison.currencyUnavailable') : t('sales.billingComparison.error'))
      }
    } catch {
      if (!controller.signal.aborted) setError(t('sales.billingComparison.error'))
    } finally {
      request.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  }

  const inputLabels = {
    lineNumber: t('sales.billingComparison.lineNumber'),
    name: t('sales.billingComparison.item'),
    quantity: t('sales.billingComparison.quantity'),
    quantityUnit: t('sales.billingComparison.quantityUnit'),
    unitPrice: t('sales.billingComparison.unitPrice'),
    discount: t('sales.billingComparison.lineDiscount'),
  }
  const fieldLabels: Record<BillingDifference['field'], string> = {
    currency: t('sales.billingComparison.currency'),
    documentDiscount: t('sales.billingComparison.documentDiscount'),
    frequency: t('sales.recurring.form.frequency', 'Frequency'),
    startsOn: t('sales.recurring.form.startsOn', 'Start date'),
    anchorDay: t('sales.billingComparison.anchorDay'),
    periodCount: t('sales.recurring.form.periodCount', 'Number of periods'),
    line: t('sales.billingComparison.line'),
    lineNumber: inputLabels.lineNumber,
    cancellation: t('sales.billingComparison.cancellation'),
    item: inputLabels.name,
    quantity: inputLabels.quantity,
    quantityUnit: inputLabels.quantityUnit,
    unitPrice: inputLabels.unitPrice,
    lineDiscount: inputLabels.discount,
  }

  function display(field: BillingDifference['field'], value: string | null) {
    if (value === null) return t('sales.billingComparison.missing')
    if (field === 'line' && value === 'present') return t('sales.billingComparison.present')
    if (field === 'frequency') {
      if (value === 'one_time') return t('sales.billingComparison.oneTime')
      if (SALES_RECURRENCE_FREQUENCIES.includes(value as SalesRecurrenceFrequency)) {
        return formatRecurrenceFrequency(value as SalesRecurrenceFrequency, t)
      }
    }
    if (field === 'periodCount' && value === 'open_ended') return t('sales.recurring.form.openEnded', 'No end date')
    return value
  }

  if (preview === 'loading') return <p role="status">{t('sales.billingComparison.loading')}</p>
  if (preview === 'error') return <Alert status="error"><AlertDescription>{t('sales.billingComparison.error')}</AlertDescription></Alert>
  if (preview.status !== 'ready') {
    return <Alert status="warning"><AlertDescription>{preview.status === 'quote_unavailable'
      ? t('sales.billingComparison.quoteUnavailable') : t('sales.billingComparison.termsUnavailable')}</AlertDescription></Alert>
  }

  return (
    <form onSubmit={compare} onChange={change} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField label={fieldLabels.currency} required>
          <Input autoComplete="off" value={currency} maxLength={3} required disabled={pending}
            onChange={(event) => setCurrency(event.target.value.toUpperCase())} />
        </FormField>
        <FormField label={fieldLabels.documentDiscount} required>
          <Input autoComplete="off" inputMode="decimal" value={discount} required disabled={pending}
            onChange={(event) => setDiscount(event.target.value)} />
        </FormField>
      </div>
      <RecurrenceFields value={recurrence} disabled={pending} onChange={(value) => { setRecurrence(value); change() }} />
      {recurrence.enabled && recurrence.frequency !== 'weekly' ? (
        <FormField label={fieldLabels.anchorDay}>
          <Input type="number" min={1} max={31} value={recurrence.anchorDay ?? ''} disabled={pending}
            onChange={(event) => setRecurrence({ ...recurrence, anchorDay: event.target.value ? Number(event.target.value) : null })} />
        </FormField>
      ) : null}

      <fieldset className="space-y-3" disabled={pending}>
        <legend className="text-sm font-medium">{t('sales.billingComparison.signedLines')}</legend>
        <p className="text-sm text-muted-foreground">{t('sales.billingComparison.linesHint')}</p>
        <div className="grid gap-3 text-sm sm:grid-cols-2">
          {(['quote', 'billing'] as const).map((side) => (
            <div key={side} className="rounded-md border p-3">
              <p className="font-medium">{side === 'quote' ? t('sales.billingComparison.quote') : t('sales.billingComparison.billing')}</p>
              <ul className="mt-1 max-h-32 space-y-1 overflow-y-auto">
                {preview[side].map((item) => (
                  <li key={item.lineNumber}>{t('sales.billingComparison.lineField', {
                    number: item.lineNumber, field: item.name || t('sales.billingComparison.present'),
                  })}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        {lines.map((line, index) => (
          <fieldset key={line.key} className="grid gap-3 rounded-md border p-3 sm:grid-cols-3">
            <legend className="text-sm text-muted-foreground">{t('sales.billingComparison.lineEntry', { number: index + 1 })}</legend>
            {(Object.keys(inputLabels) as Array<keyof typeof inputLabels>).map((field) => (
              <FormField key={field} label={inputLabels[field]} required={field !== 'quantityUnit'}>
                <Input value={line[field]} required={field !== 'quantityUnit'} autoComplete="off"
                  type={field === 'lineNumber' ? 'number' : 'text'}
                  min={field === 'lineNumber' ? 0 : undefined}
                  inputMode={field === 'name' || field === 'quantityUnit' ? undefined : field === 'lineNumber' ? 'numeric' : 'decimal'}
                  onChange={(event) => {
                    const value = event.target.value
                    setLines((previous) => previous.map((row) => row.key === line.key ? { ...row, [field]: value } : row))
                  }} />
              </FormField>
            ))}
            {lines.length > 1 ? (
              <Button type="button" variant="outline" className="self-end" onClick={() => {
                setLines((previous) => previous.filter((row) => row.key !== line.key)); change()
              }}>{t('sales.billingComparison.removeLine')}</Button>
            ) : null}
          </fieldset>
        ))}
        <Button variant="outline" type="button" disabled={lines.length >= billingComparisonLineLimit}
          onClick={() => { const line = newLine(nextRow.current++); setLines((previous) => [...previous, line]); change() }}>
          {t('sales.billingComparison.addLine')}
        </Button>
      </fieldset>

      {error ? <Alert status="error"><AlertDescription>{error}</AlertDescription></Alert> : null}
      <div role="status" aria-live="polite">
        {result?.status === 'quote_unavailable' || result?.status === 'terms_unavailable' ? (
          <Alert status="warning"><AlertDescription>{result.status === 'quote_unavailable'
            ? t('sales.billingComparison.quoteUnavailable') : t('sales.billingComparison.termsUnavailable')}</AlertDescription></Alert>
        ) : null}
        {result?.status === 'compared' ? (
          result.differences.length ? (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader><TableRow>
                  <TableHead scope="col">{t('sales.billingComparison.field')}</TableHead>
                  <TableHead scope="col">{t('sales.billingComparison.quote')}</TableHead>
                  <TableHead scope="col">{t('sales.billingComparison.signed')}</TableHead>
                  <TableHead scope="col">{t('sales.billingComparison.billing')}</TableHead>
                </TableRow></TableHeader>
                <TableBody>{result.differences.map((row, index) => (
                  <TableRow key={`${row.lineNumber}:${row.field}:${index}`}>
                    <TableCell>{row.lineNumber === null ? fieldLabels[row.field] : t('sales.billingComparison.lineField', {
                      number: row.lineNumber, field: fieldLabels[row.field],
                    })}</TableCell>
                    <TableCell>{display(row.field, row.quote)}</TableCell>
                    <TableCell>{display(row.field, row.signed)}</TableCell>
                    <TableCell>{display(row.field, row.billing)}</TableCell>
                  </TableRow>
                ))}</TableBody>
              </Table>
            </div>
          ) : <Alert status="success"><AlertDescription>{t('sales.billingComparison.match')}</AlertDescription></Alert>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>{t('sales.billingComparison.close')}</Button>
        <Button type="submit" disabled={pending}>{pending ? t('sales.billingComparison.pending') : t('sales.billingComparison.compare')}</Button>
      </DialogFooter>
    </form>
  )
}

export function BillingComparisonDialog({ orderId }: { orderId: string }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const dialog = React.useRef<HTMLDivElement>(null)

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button variant="outline" type="button">{t('sales.billingComparison.title')}</Button></DialogTrigger>
      <DialogContent ref={dialog} className="max-h-[90vh] overflow-y-auto sm:max-w-3xl"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            dialog.current?.querySelector('form')?.requestSubmit()
          }
        }}>
        <DialogHeader>
          <DialogTitle>{t('sales.billingComparison.title')}</DialogTitle>
          <DialogDescription>{t('sales.billingComparison.description')}</DialogDescription>
        </DialogHeader>
        {open ? <ComparisonForm orderId={orderId} onClose={() => setOpen(false)} /> : null}
      </DialogContent>
    </Dialog>
  )
}
