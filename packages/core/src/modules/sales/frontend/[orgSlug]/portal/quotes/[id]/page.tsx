"use client"

import * as React from 'react'
import Link from 'next/link'
import { ArrowLeft, SearchX } from 'lucide-react'
import { replaceWithPageReload } from '@open-mercato/shared/lib/navigation/pageReload'
import { buildPortalLoginHref } from '@open-mercato/shared/lib/navigation/portalReturnTo'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { usePortalContext } from '@open-mercato/ui/portal/PortalContext'
import { QuoteDocumentView } from '../../../../../components/quote-document/QuoteDocumentView'
import { AcceptQuoteDialog } from '../../../../../components/quote-document/AcceptQuoteDialog'
import { QuoteViewTrackingNotice } from '../../../../../components/quote-view-tracking/QuoteViewTrackingNotice'
import { useQuoteViewTracker } from '../../../../../components/quote-view-tracking/useQuoteViewTracker'
import type { QuoteViewTrackingRefetchResult } from '../../../../../components/quote-view-tracking/types'
import { PortalQuoteAcceptedState } from '../../../../../components/portal-quotes/PortalQuoteAcceptedState'
import {
  portalQuoteUrl,
  type PortalQuoteAcceptResponse,
  type PortalQuoteDetailResponse,
} from '../../../../../components/portal-quotes/types'

const logger = createLogger('sales')

const EMPTY_TRACKER_BODY: Record<string, unknown> = {}

const ACCEPT_MUTATION_CONTEXT_ID = 'sales-portal-quote-accept'

type Props = { params: { orgSlug: string; id: string } }

type LoadState = 'loading' | 'ready' | 'notFound' | 'error'

function formatDate(value: string | null, locale: string): string | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString(locale)
}

function readErrorMessage(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null
  const message = (result as { error?: unknown }).error
  return typeof message === 'string' && message.trim().length ? message : null
}

export default function SalesPortalQuoteDetailPage({ params }: Props) {
  const t = useT()
  const locale = useLocale()
  const { auth } = usePortalContext()
  const { user, loading } = auth
  const orgSlug = params.orgSlug
  const quoteId = params.id
  const [loadState, setLoadState] = React.useState<LoadState>('loading')
  const [data, setData] = React.useState<PortalQuoteDetailResponse | null>(null)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [accepting, setAccepting] = React.useState(false)
  const [acceptError, setAcceptError] = React.useState<string | null>(null)
  const [acceptedOrder, setAcceptedOrder] = React.useState<PortalQuoteAcceptResponse | null>(null)
  const guardedMutation = useGuardedMutation<Record<string, unknown>>({
    contextId: ACCEPT_MUTATION_CONTEXT_ID,
    blockedMessage: t('sales.quotes.public.acceptFailed', 'Failed to accept quote.'),
  })
  const { runMutation, retryLastMutation } = guardedMutation

  React.useEffect(() => {
    if (!loading && !user) replaceWithPageReload(buildPortalLoginHref(orgSlug, `/quotes/${quoteId}`))
  }, [loading, user, orgSlug, quoteId])

  React.useEffect(() => {
    if (!user || !quoteId) return
    let cancelled = false
    setLoadState('loading')
    apiCall<PortalQuoteDetailResponse>(portalQuoteUrl(quoteId))
      .then((response) => {
        if (cancelled) return
        if (response.status === 404) {
          setLoadState('notFound')
          return
        }
        if (!response.ok || !response.result) {
          setLoadState('error')
          return
        }
        setData(response.result)
        setLoadState('ready')
      })
      .catch((err: unknown) => {
        logger.error('sales.portal.quotes.load', { err })
        if (!cancelled) setLoadState('error')
      })
    return () => {
      cancelled = true
    }
  }, [quoteId, user])

  const refetchViewTracking = React.useCallback(async (): Promise<QuoteViewTrackingRefetchResult> => {
    const response = await apiCall<PortalQuoteDetailResponse>(portalQuoteUrl(quoteId))
    if (response.status === 404) return { status: 'invalid' }
    if (!response.ok || !response.result?.viewTracking) return { status: 'error' }
    return { status: 'ok', viewTracking: response.result.viewTracking }
  }, [quoteId])

  const tracker = useQuoteViewTracker({
    viewTracking: data?.viewTracking ?? null,
    startUrl: portalQuoteUrl(quoteId, 'views'),
    startBody: EMPTY_TRACKER_BODY,
    objectionUrl: portalQuoteUrl(quoteId, 'objections'),
    objectionBody: EMPTY_TRACKER_BODY,
    refetchViewTracking,
    enabled: Boolean(user && data && !acceptedOrder),
  })

  const handleAccept = React.useCallback(async () => {
    if (accepting) return
    setAccepting(true)
    setAcceptError(null)
    try {
      const response = await runMutation({
        operation: () => apiCall<PortalQuoteAcceptResponse>(portalQuoteUrl(quoteId, 'accept'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        context: {
          moduleId: 'sales',
          entityId: 'sales.quote',
          operation: 'portal_accept',
          quoteId,
          formId: ACCEPT_MUTATION_CONTEXT_ID,
          resourceKind: 'sales.quote',
          resourceId: quoteId,
          retryLastMutation,
        },
        mutationPayload: { quoteId },
      })
      if (response.ok && response.result?.orderNumber) {
        setDialogOpen(false)
        setAcceptedOrder(response.result)
        return
      }
      setAcceptError(readErrorMessage(response.result) ?? t('sales.quotes.public.acceptFailed', 'Failed to accept quote.'))
    } catch (err) {
      logger.error('sales.portal.quotes.accept', { err })
      setAcceptError(t('sales.quotes.public.acceptFailed', 'Failed to accept quote.'))
    } finally {
      setAccepting(false)
    }
  }, [accepting, quoteId, retryLastMutation, runMutation, t])

  const openAcceptDialog = React.useCallback(() => {
    setAcceptError(null)
    setDialogOpen(true)
  }, [])

  if (loading) {
    return <div className="flex items-center justify-center py-20"><Spinner /></div>
  }

  if (!user) return null

  const backLink = (
    <Button asChild variant="ghost" size="sm">
      <Link href={`/${orgSlug}/portal/quotes`}>
        <ArrowLeft className="size-4" aria-hidden />
        {t('sales.portal.quotes.backToList', 'Back to quotes')}
      </Link>
    </Button>
  )

  if (acceptedOrder) {
    return (
      <div className="mx-auto w-full max-w-3xl pt-2">
        <PortalQuoteAcceptedState orgSlug={orgSlug} orderNumber={acceptedOrder.orderNumber} />
      </div>
    )
  }

  if (loadState === 'loading') {
    return <LoadingMessage label={t('sales.quotes.public.loading', 'Loading quote…')} />
  }

  if (loadState === 'notFound') {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-4 pt-2">
        {backLink}
        <EmptyState
          variant="subtle"
          size="lg"
          icon={<SearchX className="size-6" aria-hidden />}
          title={t('sales.portal.quotes.notFound.title', 'Quote not available')}
          description={t('sales.portal.quotes.notFound.description', 'This quote does not exist, was not sent to you or has already been accepted.')}
        />
      </div>
    )
  }

  if (loadState === 'error' || !data) {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-4 pt-2">
        {backLink}
        <ErrorMessage label={t('sales.portal.quotes.errors.loadDetail', 'Failed to load the quote.')} />
      </div>
    )
  }

  const validUntil = formatDate(data.quote.validUntil, locale)
  const printNote = data.isExpired
    ? validUntil
      ? t('sales.quotes.public.printExpired', 'This quote expired on {{date}}.', { date: validUntil })
      : t('sales.quotes.public.expired', 'This quote has expired.')
    : validUntil
      ? t('sales.portal.quotes.printValidUntil', 'Valid until {{date}}. Accept online in the customer portal.', { date: validUntil })
      : t('sales.portal.quotes.printAcceptHint', 'Accept online in the customer portal.')
  const showsNotice = Boolean(tracker.viewTracking && tracker.viewTracking.mode !== 'off') || tracker.linkInvalid

  return (
    <>
      <div className={showsNotice ? 'mx-auto w-full max-w-3xl space-y-6 pb-40 pt-2' : 'mx-auto w-full max-w-3xl space-y-6 pt-2'}>
        {backLink}
        <QuoteDocumentView
          data={data}
          printNote={printNote}
          actions={data.canAccept ? (
            <Button type="button" onClick={openAcceptDialog} disabled={accepting}>
              {t('sales.portal.quotes.accept.button', 'Accept quote')}
            </Button>
          ) : null}
        />
      </div>
      <AcceptQuoteDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onConfirm={() => void handleAccept()}
        quoteNumber={data.quote.quoteNumber}
        accepting={accepting}
        error={acceptError}
      />
      <QuoteViewTrackingNotice tracker={tracker} channel="portal" />
    </>
  )
}
