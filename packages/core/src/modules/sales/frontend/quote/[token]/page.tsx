"use client"

import * as React from 'react'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { SearchX } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sales')

<<<<<<< HEAD
=======
type AcceptError =
  | { kind: 'started' }
  | { kind: 'changed'; message: string }
  | { kind: 'failed'; message: string }

function readRefusalMessage(err: unknown): string | null {
  if (!(err instanceof Error)) return null
  const status = 'status' in err ? (err as { status?: unknown }).status : undefined
  if (typeof status !== 'number' || status < 400 || status >= 500) return null
  const message = err.message.trim()
  if (!message || message.startsWith('[internal]')) return null
  if (message === `Request failed (${status})`) return null
  return message
}

>>>>>>> 21e3f274e7 (fix(sales): invalidate sent quote acceptance link on line and adjustment edits (#14493))
type PublicQuoteResponse = {
  quote: {
    quoteNumber: string
    currencyCode: string
    validFrom: string | null
    validUntil: string | null
    status: string | null
    updatedAt?: string | null
    subtotalNetAmount: string
    subtotalGrossAmount: string
    discountTotalAmount: string
    taxTotalAmount: string
    grandTotalNetAmount: string
    grandTotalGrossAmount: string
  }
  lines: Array<{
    lineNumber: number | null
    kind: string
    name: string | null
    description: string | null
    quantity: string
    quantityUnit: string | null
    normalizedQuantity: string
    normalizedUnit: string | null
    unitPriceReference?: {
      referenceUnitCode?: string | null
      referenceUnit?: string | null
      grossPerReference?: string | null
      netPerReference?: string | null
    } | null
    currencyCode: string
    totalGrossAmount: string
  }>
  isExpired: boolean
}

export default function QuotePublicPage({ params }: { params: { token: string } }) {
  const t = useT()
  const token = params?.token
  const [loading, setLoading] = React.useState(true)
  const [accepting, setAccepting] = React.useState(false)
  const [data, setData] = React.useState<PublicQuoteResponse | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [acceptedOrder, setAcceptedOrder] = React.useState<{ orderId: string; orderNumber: string } | null>(null)
  const mountedRef = React.useRef(true)
  const tRef = React.useRef(t)
  tRef.current = t

  React.useEffect(() => {
<<<<<<< HEAD
    let mounted = true
    async function run() {
      if (!token) return
      setLoading(true)
      setError(null)
      try {
        const call = await apiCallOrThrow<PublicQuoteResponse>(`/api/sales/quotes/public/${token}`, {
          method: 'GET',
        })
        if (!mounted) return
        setData(call.result ?? null)
      } catch (err) {
        logger.error('sales.quotes.public.load', { err })
        if (!mounted) return
        setError(t('sales.quotes.public.failed'))
      } finally {
        if (mounted) setLoading(false)
      }
    }
    void run()
=======
    mountedRef.current = true
>>>>>>> 21e3f274e7 (fix(sales): invalidate sent quote acceptance link on line and adjustment edits (#14493))
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadQuote = React.useCallback(async () => {
    if (!token) return
    setLoading(true)
    setError(null)
    setAcceptError(null)
    try {
      const call = await apiCallOrThrow<PublicQuoteResponse>(`/api/sales/quotes/public/${token}`, {
        method: 'GET',
      })
      if (!mountedRef.current) return
      setData(call.result ?? null)
    } catch (err) {
      const status = err && typeof err === 'object' && 'status' in err ? (err as { status?: unknown }).status : undefined
      if (status === 404) {
        if (!mountedRef.current) return
        setError(tRef.current('sales.quotes.public.unavailable', 'This quote is no longer available.'))
        return
      }
      logger.error('sales.quotes.public.load', { err })
      if (!mountedRef.current) return
      setError(tRef.current('sales.quotes.public.failed'))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [token])

  React.useEffect(() => {
    void loadQuote()
  }, [loadQuote])

  const handleAccept = React.useCallback(async () => {
    if (!token) return
    setAccepting(true)
    setError(null)
    try {
      const payload: { token: string; expectedUpdatedAt?: string } = { token }
      if (data?.quote.updatedAt) {
        payload.expectedUpdatedAt = data.quote.updatedAt
      }
      const call = await apiCallOrThrow<{ orderId: string; orderNumber: string }>(`/api/sales/quotes/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      setAcceptedOrder(call.result ?? null)
    } catch (err) {
<<<<<<< HEAD
=======
      if (err instanceof Error && 'code' in err && err.code === 'recurring_quote_started') {
        setAcceptError({ kind: 'started' })
        return
      }
      if (err instanceof Error && 'code' in err && err.code === 'quote_changed') {
        const refusal = readRefusalMessage(err) ?? t(
          'sales.quotes.accept.changed',
          'This quote has been updated since you opened it. Please reload the page to review the latest terms before accepting.',
        )
        setAcceptError({ kind: 'changed', message: refusal })
        return
      }
      const refusal = readRefusalMessage(err)
      if (refusal) {
        setAcceptError({ kind: 'failed', message: refusal })
        return
      }
>>>>>>> 21e3f274e7 (fix(sales): invalidate sent quote acceptance link on line and adjustment edits (#14493))
      logger.error('sales.quotes.accept', { err })
      setError(t('sales.quotes.public.acceptFailed'))
    } finally {
      setAccepting(false)
    }
  }, [token, data?.quote.updatedAt, t])

  if (loading) {
    return (
      <main className="mx-auto max-w-3xl p-6">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="h-4 w-4 animate-spin" />
          {t('sales.quotes.public.loading')}
        </p>
      </main>
    )
  }

  if (error || !data) {
    return (
      <main className="mx-auto max-w-3xl p-6 space-y-2">
        <h1 className="text-2xl font-semibold">{t('sales.quotes.public.pageTitle')}</h1>
        <EmptyState
          variant="subtle"
          size="lg"
          icon={<SearchX className="h-6 w-6" aria-hidden />}
          title={error ?? t('sales.quotes.public.notFound')}
        />
      </main>
    )
  }

  if (acceptedOrder) {
    return (
      <main className="mx-auto max-w-3xl p-6 space-y-2">
        <h1 className="text-2xl font-semibold">{t('sales.quotes.public.acceptedTitle')}</h1>
        <p className="text-sm text-muted-foreground">{t('sales.quotes.public.acceptedMessage', { orderNumber: acceptedOrder.orderNumber })}</p>
      </main>
    )
  }

  return (
    <main className="mx-auto max-w-3xl p-6 space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('sales.quotes.public.pageTitle')} {data.quote.quoteNumber}</h1>
        <p className="text-sm text-muted-foreground">
          {data.quote.validUntil ? t('sales.quotes.public.validUntil', { date: new Date(data.quote.validUntil).toLocaleDateString() }) : t('sales.quotes.public.noValidityDate')}
        </p>
      </header>

      {data.isExpired ? (
        <section className="rounded-lg border p-4">
          <p className="font-medium">{t('sales.quotes.public.expired')}</p>
          <p className="text-sm text-muted-foreground">{t('sales.quotes.public.expiredMessage')}</p>
        </section>
      ) : null}

      <section className="rounded-lg border p-4 space-y-3">
        <h2 className="font-medium">{t('sales.quotes.public.items')}</h2>
        <div className="space-y-2">
          {data.lines.map((line) => (
            <div key={`${line.lineNumber ?? 'x'}-${line.name ?? ''}`} className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="font-medium truncate">{line.name ?? t('sales.quotes.public.item')}</p>
                {line.description ? <p className="text-sm text-muted-foreground">{line.description}</p> : null}
                <p className="text-sm text-muted-foreground">
                  {t('sales.quotes.public.qty', { quantity: line.quantity })}
                  {line.quantityUnit ? ` ${line.quantityUnit}` : ''}
                </p>
                {line.normalizedUnit && (line.normalizedUnit !== line.quantityUnit || line.normalizedQuantity !== line.quantity) ? (
                  <p className="text-xs text-muted-foreground">
                    {line.normalizedQuantity} {line.normalizedUnit}
                  </p>
                ) : null}
                {(line.unitPriceReference?.grossPerReference || line.unitPriceReference?.netPerReference) ? (
                  <p className="text-xs text-muted-foreground">
                    {(line.unitPriceReference?.grossPerReference ?? line.unitPriceReference?.netPerReference) ?? ''}{' '}
                    {line.currencyCode}{' '}
                    {t('sales.quotes.public.perReferenceUnit', 'per 1 {{unit}}', {
                      unit:
                        line.unitPriceReference?.referenceUnitCode ??
                        line.unitPriceReference?.referenceUnit ??
                        t('sales.quotes.public.defaultUnit', 'unit'),
                    })}
                  </p>
                ) : null}
              </div>
              <div className="text-right text-sm">
                <p>
                  {line.totalGrossAmount} {line.currencyCode}
                </p>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-lg border p-4 space-y-2">
        <h2 className="font-medium">{t('sales.quotes.public.totals')}</h2>
        <div className="flex items-center justify-between text-sm">
          <span>{t('sales.quotes.public.subtotalGross')}</span>
          <span>
            {data.quote.subtotalGrossAmount} {data.quote.currencyCode}
          </span>
        </div>
        <div className="flex items-center justify-between text-sm">
          <span>{t('sales.quotes.public.discount')}</span>
          <span>
            {data.quote.discountTotalAmount} {data.quote.currencyCode}
          </span>
        </div>
        <div className="flex items-center justify-between text-sm">
          <span>{t('sales.quotes.public.tax')}</span>
          <span>
            {data.quote.taxTotalAmount} {data.quote.currencyCode}
          </span>
        </div>
        <div className="flex items-center justify-between font-medium">
          <span>{t('sales.quotes.public.total')}</span>
          <span>
            {data.quote.grandTotalGrossAmount} {data.quote.currencyCode}
          </span>
        </div>
      </section>

<<<<<<< HEAD
      {!data.isExpired ? (
        <div className="space-y-2">
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
          <Button onClick={() => void handleAccept()} disabled={accepting}>
            {accepting ? <Spinner className="mr-2 h-4 w-4 animate-spin" /> : null}
            {t('sales.quotes.public.acceptButton')}
          </Button>
=======
      {acceptError?.kind === 'failed' || acceptError?.kind === 'changed' ? (
        <Alert status="error">
          <AlertDescription>{acceptError.message}</AlertDescription>
        </Alert>
      ) : null}
      {!data.isExpired && !recurrenceStarted ? (
        <div className="space-y-2">
          {acceptError?.kind === 'changed' ? (
            <Button type="button" variant="outline" onClick={() => void loadQuote()} disabled={loading}>
              {t('sales.quotes.public.reloadButton', 'Reload quote')}
            </Button>
          ) : (
            <Button type="button" onClick={() => void handleAccept()} disabled={accepting}>
              {accepting ? <Spinner className="mr-2 h-4 w-4 animate-spin" /> : null}
              {t('sales.quotes.public.acceptButton')}
            </Button>
          )}
>>>>>>> 21e3f274e7 (fix(sales): invalidate sent quote acceptance link on line and adjustment edits (#14493))
        </div>
      ) : null}
    </main>
  )
}

