"use client"

import * as React from 'react'
import Link from 'next/link'
import { Info } from 'lucide-react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { LoadingMessage, ErrorMessage, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useGrantedFeatures } from '../../../components/quote-view-tracking/useGrantedFeatures'
import { QuoteViewKpis } from './QuoteViewKpis'
import { QUOTE_VIEWS_PAGE_SIZE, QuoteViewsTable } from './QuoteViewsTable'
import { QuoteViewErasureActions } from './QuoteViewErasureActions'
import type { QuoteViewsDocumentKind, QuoteViewsResponse } from './types'

export const QUOTE_VIEWS_POLL_MS = 20_000

type QuoteViewsContext = {
  kind: QuoteViewsDocumentKind
  record: { id: string; status?: string | null }
}

function readContext(context: unknown): QuoteViewsContext | null {
  if (!context || typeof context !== 'object') return null
  const candidate = context as { kind?: unknown; record?: unknown }
  if (candidate.kind !== 'quote' && candidate.kind !== 'order') return null
  const record = candidate.record
  if (!record || typeof record !== 'object') return null
  const id = (record as { id?: unknown }).id
  if (typeof id !== 'string' || !id) return null
  const status = (record as { status?: unknown }).status
  return { kind: candidate.kind, record: { id, status: typeof status === 'string' ? status : null } }
}

export function QuoteViewsWidget({ context }: InjectionWidgetComponentProps<unknown, unknown>) {
  const t = useT()
  const documentContext = readContext(context)
  const kind = documentContext?.kind ?? 'quote'
  const documentId = documentContext?.record.id ?? null
  const documentStatus = documentContext?.record.status ?? null
  const features = useGrantedFeatures([
    'sales.quote_views.manage',
    'sales.settings.manage',
    kind === 'quote' ? 'sales.quotes.manage' : 'sales.orders.manage',
  ])
  const canManage = features.has('sales.quote_views.manage') && features.has(kind === 'quote' ? 'sales.quotes.manage' : 'sales.orders.manage')
  const canConfigure = features.has('sales.settings.manage')

  const [page, setPage] = React.useState(1)
  const [data, setData] = React.useState<QuoteViewsResponse | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const requestSequenceRef = React.useRef(0)
  const appliedSequenceRef = React.useRef(0)
  const pageRef = React.useRef(page)
  pageRef.current = page

  const load = React.useCallback(async (targetPage: number, silent: boolean) => {
    if (!documentId) return
    const sequence = requestSequenceRef.current + 1
    requestSequenceRef.current = sequence
    if (!silent) setLoading(true)
    const query = new URLSearchParams({
      documentKind: kind,
      documentId,
      page: String(targetPage),
      pageSize: String(QUOTE_VIEWS_PAGE_SIZE),
    })
    try {
      const call = await apiCall<QuoteViewsResponse>(`/api/sales/quote-views?${query.toString()}`)
      if (sequence < appliedSequenceRef.current) return
      appliedSequenceRef.current = sequence
      if (!call.ok || !call.result) {
        setError(t('sales.quotes.views.error', 'Failed to load customer views.'))
        return
      }
      setError(null)
      setData(call.result)
    } catch {
      if (sequence < appliedSequenceRef.current) return
      appliedSequenceRef.current = sequence
      setError(t('sales.quotes.views.error', 'Failed to load customer views.'))
    } finally {
      if (sequence === requestSequenceRef.current) setLoading(false)
    }
  }, [documentId, kind, t])

  React.useEffect(() => {
    void load(page, false)
  }, [load, page])

  React.useEffect(() => {
    if (typeof window === 'undefined') return
    const handleFocus = () => {
      void load(pageRef.current, true)
    }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [load])

  const viewingNow = data?.summary.viewingNow === true
  React.useEffect(() => {
    if (!viewingNow || typeof window === 'undefined') return
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(pageRef.current, true)
    }, QUOTE_VIEWS_POLL_MS)
    return () => window.clearInterval(intervalId)
  }, [load, viewingNow])

  const reload = React.useCallback(() => {
    void load(pageRef.current, false)
  }, [load])

  if (!documentId) {
    return <ErrorMessage label={t('sales.quotes.views.error', 'Failed to load customer views.')} />
  }
  if (!data) {
    if (error) return <ErrorMessage label={error} />
    return <LoadingMessage label={t('sales.quotes.views.loading', 'Loading customer views…')} />
  }

  const hasVisits = data.total > 0
  const trackingOff = data.trackingMode === 'off'
  const notSent = kind === 'quote' && documentStatus === 'draft'

  return (
    <div className="space-y-4" data-testid="sales-quote-views">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t('sales.quotes.views.tabLabel', 'Customer views')}</h3>
        <SimpleTooltip content={t('sales.quotes.views.accuracyHint', 'Times are estimates.')}>
          <IconButton type="button" variant="ghost" size="sm" aria-label={t('sales.quotes.views.accuracyHintLabel', 'How view times are measured')}>
            <Info className="size-4" aria-hidden />
          </IconButton>
        </SimpleTooltip>
      </div>
      {error ? <ErrorMessage label={error} /> : null}
      {trackingOff ? (
        <Alert
          status="information"
          action={canConfigure ? (
            <Button asChild variant="link" size="sm">
              <Link href="/backend/config/sales">{t('sales.quotes.views.openSettings', 'Open sales configuration')}</Link>
            </Button>
          ) : undefined}
        >
          {t('sales.quotes.views.trackingOff', 'View tracking is off. Customer views of quotes are not recorded.')}
        </Alert>
      ) : null}
      <QuoteViewErasureActions
        kind={kind}
        documentId={documentId}
        objectionCount={data.summary.objectionCount}
        hasVisits={hasVisits}
        canManage={canManage}
        onChanged={reload}
      />
      {!hasVisits ? (
        trackingOff ? null : (
          <TabEmptyState
            title={notSent
              ? t('sales.quotes.views.notSent', 'This quote has not been sent yet')
              : t('sales.quotes.views.noViews', 'No recorded views yet')}
            description={notSent
              ? t('sales.quotes.views.notSentDescription', 'Views are recorded after the quote is sent to the customer.')
              : t('sales.quotes.views.noViewsDescription', 'Visits appear here once the customer has read the quote for a few seconds.')}
          />
        )
      ) : (
        <>
          <QuoteViewKpis summary={data.summary} />
          <QuoteViewsTable
            items={data.items}
            total={data.total}
            page={data.page}
            pageSize={data.pageSize}
            isLoading={loading}
            onPageChange={setPage}
            onRefresh={reload}
          />
        </>
      )}
    </div>
  )
}

export default QuoteViewsWidget
