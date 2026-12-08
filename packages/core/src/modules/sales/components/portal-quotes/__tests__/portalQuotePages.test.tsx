/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { QuoteViewTrackerApi, QuoteViewTrackerOptions } from '../../quote-view-tracking/types'

const apiCallMock = jest.fn()
const replaceWithPageReloadMock = jest.fn()
const routerPushMock = jest.fn()
const trackerOptionsSpy = jest.fn()
const noticeSpy = jest.fn()
const portalState: { auth: { user: { id: string } | null; loading: boolean } } = {
  auth: { user: { id: 'cu-1' }, loading: false },
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallbackOrParams?: unknown, params?: Record<string, unknown>) => {
    const template = typeof fallbackOrParams === 'string' ? fallbackOrParams : key
    const values = (typeof fallbackOrParams === 'object' ? fallbackOrParams : params) as Record<string, unknown> | undefined
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(values?.[name] ?? ''))
  }
  return {
    ...jest.requireActual('@open-mercato/shared/lib/i18n/context'),
    useT: () => translate,
    useOptionalT: () => translate,
    useLocale: () => 'en',
  }
})

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/portal/PortalContext', () => ({
  usePortalContext: () => portalState,
}))

jest.mock('@open-mercato/shared/lib/navigation/pageReload', () => ({
  replaceWithPageReload: (...args: unknown[]) => replaceWithPageReloadMock(...args),
  navigateWithPageReload: jest.fn(),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: routerPushMock }),
}))

jest.mock('../../quote-view-tracking/useQuoteViewTracker', () => ({
  useQuoteViewTracker: (options: QuoteViewTrackerOptions): QuoteViewTrackerApi => {
    trackerOptionsSpy(options)
    return {
      viewTracking: options.viewTracking ?? null,
      decision: 'none',
      linkInvalid: false,
      choiceNotSaved: false,
      busy: false,
      hasVisit: false,
      allow: jest.fn(),
      decline: jest.fn(),
      acknowledge: jest.fn(),
      object: jest.fn(async () => true),
    }
  },
}))

jest.mock('../../quote-view-tracking/QuoteViewTrackingNotice', () => ({
  QuoteViewTrackingNotice: (props: { channel?: string }) => {
    noticeSpy(props)
    return <div data-testid="notice" data-channel={props.channel} />
  },
}))

import PortalQuoteDetailPage from '../../../frontend/[orgSlug]/portal/quotes/[id]/page'
import PortalQuotesListPage from '../../../frontend/[orgSlug]/portal/quotes/page'

const viewTracking = { mode: 'notice' as const, controllerName: 'Acme', privacyPolicyUrl: null, retentionDays: 180, objected: false }

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: 'q-1',
    canAccept: true,
    isExpired: false,
    viewTracking,
    seller: { name: 'Acme', logoUrl: null, logoPreserveAspectRatio: false },
    quote: {
      quoteNumber: 'SQ-1001',
      currencyCode: 'EUR',
      validFrom: null,
      validUntil: null,
      status: 'sent',
      subtotalNetAmount: '100.00',
      subtotalGrossAmount: '123.00',
      discountTotalAmount: '0.00',
      taxTotalAmount: '23.00',
      grandTotalNetAmount: '100.00',
      grandTotalGrossAmount: '123.00',
    },
    lines: [],
    ...overrides,
  }
}

function lastTrackerOptions(): QuoteViewTrackerOptions {
  return trackerOptionsSpy.mock.calls[trackerOptionsSpy.mock.calls.length - 1][0]
}

beforeEach(() => {
  jest.clearAllMocks()
  portalState.auth = { user: { id: 'cu-1' }, loading: false }
})

describe('portal quote detail page', () => {
  it('wires the tracker to the portal routes and renders the portal notice', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: detail() })
    render(<PortalQuoteDetailPage params={{ orgSlug: 'acme', id: 'q-1' }} />)
    await screen.findByRole('button', { name: 'Save as PDF' })
    expect(apiCallMock).toHaveBeenCalledWith('/api/sales/portal/quotes/q-1')
    const options = lastTrackerOptions()
    expect(options.startUrl).toBe('/api/sales/portal/quotes/q-1/views')
    expect(options.objectionUrl).toBe('/api/sales/portal/quotes/q-1/objections')
    expect(options.objectionBody).toEqual({})
    expect(options.startBody).toEqual({})
    expect(options.viewTracking).toEqual(viewTracking)
    expect(options.enabled).toBe(true)
    expect(screen.getByTestId('notice')).toHaveAttribute('data-channel', 'portal')
    expect(screen.getByRole('button', { name: 'Save as PDF' })).toBeInTheDocument()
  })

  it('maps a 404 refetch to an invalid link', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: detail() })
    render(<PortalQuoteDetailPage params={{ orgSlug: 'acme', id: 'q-1' }} />)
    await screen.findByRole('button', { name: 'Save as PDF' })
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 404, result: null })
    await expect(lastTrackerOptions().refetchViewTracking()).resolves.toEqual({ status: 'invalid' })
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: detail({ viewTracking: { ...viewTracking, objected: true } }) })
    await expect(lastTrackerOptions().refetchViewTracking()).resolves.toEqual({
      status: 'ok',
      viewTracking: { ...viewTracking, objected: true },
    })
  })

  it('hides Accept when canAccept is false', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: detail({ canAccept: false }) })
    render(<PortalQuoteDetailPage params={{ orgSlug: 'acme', id: 'q-1' }} />)
    await screen.findByRole('button', { name: 'Save as PDF' })
    expect(screen.queryByRole('button', { name: 'Accept quote' })).toBeNull()
  })

  it('accepts through the dialog and replaces the document with the success state', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: detail() })
    render(<PortalQuoteDetailPage params={{ orgSlug: 'acme', id: 'q-1' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept quote' }))
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { orderId: 'o-1', orderNumber: 'SO-77' } })
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', metaKey: true })
    })
    expect(apiCallMock).toHaveBeenLastCalledWith(
      '/api/sales/portal/quotes/q-1/accept',
      expect.objectContaining({ method: 'POST' }),
    )
    await screen.findByText('Quote accepted. Your order number is SO-77.')
    expect(screen.queryByRole('button', { name: 'Save as PDF' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Back to quotes' })).toHaveAttribute('href', '/acme/portal/quotes')
    expect(lastTrackerOptions().enabled).toBe(false)
  })

  it('shows the server error in the dialog when the accept fails', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: detail() })
    render(<PortalQuoteDetailPage params={{ orgSlug: 'acme', id: 'q-1' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept quote' }))
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 400, result: { error: 'This quote has expired.' } })
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Accept quote' }).at(-1)!)
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('This quote has expired.')
  })

  it('shows the not-available state on 404', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 404, result: null })
    render(<PortalQuoteDetailPage params={{ orgSlug: 'acme', id: 'q-1' }} />)
    await screen.findByText('Quote not available')
  })

  it('redirects an anonymous visitor to login with returnTo', async () => {
    portalState.auth = { user: null, loading: false }
    render(<PortalQuoteDetailPage params={{ orgSlug: 'acme', id: 'q-1' }} />)
    await waitFor(() => expect(replaceWithPageReloadMock).toHaveBeenCalledWith('/acme/portal/login?returnTo=%2Fquotes%2Fq-1'))
    expect(apiCallMock).not.toHaveBeenCalled()
  })
})

function renderList() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <PortalQuotesListPage params={{ orgSlug: 'acme' }} />
    </QueryClientProvider>,
  )
}

describe('portal quote list page', () => {
  it('loads the first page and renders rows with a status badge', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        items: [
          { id: 'q-1', quoteNumber: 'SQ-1001', status: 'sent', sentAt: '2026-11-01T10:00:00Z', validUntil: null, grandTotalGrossAmount: '123.00', currencyCode: 'EUR', isExpired: false },
          { id: 'q-2', quoteNumber: 'SQ-1002', status: 'sent', sentAt: null, validUntil: '2026-01-01T00:00:00Z', grandTotalGrossAmount: '50.00', currencyCode: 'EUR', isExpired: true },
        ],
        total: 2,
        page: 1,
        pageSize: 20,
      },
    })
    renderList()
    await screen.findByText('SQ-1001')
    expect(apiCallMock).toHaveBeenCalledWith('/api/sales/portal/quotes?page=1&pageSize=20')
    expect(screen.getByText('123.00 EUR')).toBeInTheDocument()
    expect(screen.getByText('Awaiting your decision')).toBeInTheDocument()
    expect(screen.getByText('Expired')).toBeInTheDocument()
  })

  it('shows the empty state when there are no quotes', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { items: [], total: 0, page: 1, pageSize: 20 } })
    renderList()
    await screen.findByText('No quotes yet')
  })
})
