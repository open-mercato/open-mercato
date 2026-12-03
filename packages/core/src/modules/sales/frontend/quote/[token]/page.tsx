"use client"

import * as React from 'react'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { SearchX } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { QuoteDocumentView, type QuoteDocumentData } from '../../../components/quote-document/QuoteDocumentView'
import { QuoteViewTrackingNotice } from '../../../components/quote-view-tracking/QuoteViewTrackingNotice'
import { useQuoteViewTracker } from '../../../components/quote-view-tracking/useQuoteViewTracker'
import type {
  QuoteViewTrackingBlock,
  QuoteViewTrackingRefetchResult,
} from '../../../components/quote-view-tracking/types'

const logger = createLogger('sales')

const QUOTE_VIEWS_URL = '/api/sales/quote-views'
const QUOTE_VIEW_OBJECTIONS_URL = '/api/sales/quote-views/objections'

type PublicQuoteResponse = QuoteDocumentData & {
  viewTracking?: QuoteViewTrackingBlock | null
}

function formatDate(value: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString()
}

export default function QuotePublicPage({ params }: { params: { token: string } }) {
  const t = useT()
  const token = params?.token
  const [loading, setLoading] = React.useState(true)
  const [accepting, setAccepting] = React.useState(false)
  const [data, setData] = React.useState<PublicQuoteResponse | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [acceptError, setAcceptError] = React.useState<string | null>(null)
  const [acceptedOrder, setAcceptedOrder] = React.useState<{ orderId: string; orderNumber: string } | null>(null)

  React.useEffect(() => {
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
    return () => {
      mounted = false
    }
  }, [token, t])

  const refetchViewTracking = React.useCallback(async (): Promise<QuoteViewTrackingRefetchResult> => {
    if (!token) return { status: 'invalid' }
    const call = await apiCall<PublicQuoteResponse>(`/api/sales/quotes/public/${token}`, {
      method: 'GET',
      referrerPolicy: 'no-referrer',
    })
    if (call.status === 404) return { status: 'invalid' }
    if (!call.ok || !call.result?.viewTracking) return { status: 'error' }
    return { status: 'ok', viewTracking: call.result.viewTracking }
  }, [token])

  const trackerBody = React.useMemo(() => ({ token }), [token])
  const tracker = useQuoteViewTracker({
    viewTracking: data?.viewTracking ?? null,
    startUrl: QUOTE_VIEWS_URL,
    startBody: trackerBody,
    objectionUrl: QUOTE_VIEW_OBJECTIONS_URL,
    objectionBody: trackerBody,
    refetchViewTracking,
    enabled: Boolean(token && data && !acceptedOrder),
  })

  const handleAccept = React.useCallback(async () => {
    if (!token) return
    setAccepting(true)
    setAcceptError(null)
    try {
      const call = await apiCallOrThrow<{ orderId: string; orderNumber: string }>(`/api/sales/quotes/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      setAcceptedOrder(call.result ?? null)
    } catch (err) {
      logger.error('sales.quotes.accept', { err })
      setAcceptError(t('sales.quotes.public.acceptFailed'))
    } finally {
      setAccepting(false)
    }
  }, [token, t])

  if (loading) {
    return (
      <main className="mx-auto max-w-3xl p-6">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4 animate-spin" />
          {t('sales.quotes.public.loading')}
        </p>
      </main>
    )
  }

  if (error || !data) {
    return (
      <main className="mx-auto max-w-3xl space-y-2 p-6">
        <h1 className="text-2xl font-semibold">{t('sales.quotes.public.pageTitle')}</h1>
        <EmptyState
          variant="subtle"
          size="lg"
          icon={<SearchX className="size-6" aria-hidden />}
          title={error ?? t('sales.quotes.public.notFound')}
        />
      </main>
    )
  }

  if (acceptedOrder) {
    return (
      <main className="mx-auto max-w-3xl space-y-2 p-6">
        <h1 className="text-2xl font-semibold">{t('sales.quotes.public.acceptedTitle')}</h1>
        <p className="text-sm text-muted-foreground">{t('sales.quotes.public.acceptedMessage', { orderNumber: acceptedOrder.orderNumber })}</p>
      </main>
    )
  }

  const validUntil = formatDate(data.quote.validUntil)
  const acceptNote = validUntil
    ? t('sales.quotes.public.tracking.printValidUntil', 'Valid until {{date}}. Accept online via the link in your email.', { date: validUntil })
    : t('sales.quotes.public.printAcceptHint', 'Accept online via the link in your email.')
  const expiredNote = validUntil
    ? t('sales.quotes.public.printExpired', 'This quote expired on {{date}}.', { date: validUntil })
    : t('sales.quotes.public.expired')
  const printNote = data.isExpired ? expiredNote : acceptNote
  const showsNotice = Boolean(tracker.viewTracking && tracker.viewTracking.mode !== 'off') || tracker.linkInvalid

  return (
    <>
      <main className={showsNotice ? 'mx-auto max-w-3xl space-y-6 p-6 pb-40' : 'mx-auto max-w-3xl space-y-6 p-6'}>
        <QuoteDocumentView
          data={data}
          printNote={printNote}
          actions={!data.isExpired ? (
            <div className="space-y-2">
              <Button type="button" onClick={() => void handleAccept()} disabled={accepting}>
                {accepting ? <Spinner className="mr-2 size-4 animate-spin" /> : null}
                {t('sales.quotes.public.acceptButton')}
              </Button>
              {acceptError ? <p className="text-sm text-status-error-text">{acceptError}</p> : null}
            </div>
          ) : null}
        />
      </main>
      <QuoteViewTrackingNotice tracker={tracker} channel="public_link" />
    </>
  )
}
