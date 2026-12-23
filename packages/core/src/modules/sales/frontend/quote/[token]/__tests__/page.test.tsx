/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import QuotePublicPage from '../page'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const mockApiCallOrThrow = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

describe('QuotePublicPage unavailable / not-found handling (#8665)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('shows the unavailable message instead of the generic load failure when the quote link returns 404', async () => {
    mockApiCallOrThrow.mockRejectedValue(Object.assign(new Error('Quote not found.'), { status: 404 }))

    render(<QuotePublicPage params={{ token: '00000000-0000-4000-8000-000000000001' }} />)

    await waitFor(() => {
      expect(screen.getByText('This quote is no longer available.')).toBeInTheDocument()
    })
    expect(screen.queryByText('sales.quotes.public.failed')).not.toBeInTheDocument()
  })

  it('keeps the generic load failure message for unexpected non-404 errors', async () => {
    mockApiCallOrThrow.mockRejectedValue(Object.assign(new Error('Server error'), { status: 500 }))

    render(<QuotePublicPage params={{ token: '00000000-0000-4000-8000-000000000002' }} />)

    await waitFor(() => {
      expect(screen.getByText('sales.quotes.public.failed')).toBeInTheDocument()
    })
    expect(screen.queryByText('This quote is no longer available.')).not.toBeInTheDocument()
  })
})

const quoteResponse = {
  quote: {
    quoteNumber: 'SQ-1',
    currencyCode: 'EUR',
    validFrom: null,
    validUntil: null,
    status: 'sent',
    subtotalNetAmount: '615.00',
    subtotalGrossAmount: '615.00',
    discountTotalAmount: '0',
    taxTotalAmount: '0',
    grandTotalNetAmount: '620.00',
    grandTotalGrossAmount: '620.00',
  },
  recurrence: null,
  lines: [],
  isExpired: false,
}

const REFUSAL = 'This quote needs approval for its current total before it can be accepted. Please contact the seller.'

async function clickAccept(acceptError: Error) {
  mockApiCallOrThrow.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/sales/quotes/public/')) return { ok: true, status: 200, result: quoteResponse }
    throw acceptError
  })
  render(<QuotePublicPage params={{ token: '00000000-0000-4000-8000-000000000003' }} />)
  const button = await screen.findByRole('button', { name: 'sales.quotes.public.acceptButton' })
  fireEvent.click(button)
}

describe('QuotePublicPage acceptance refusal', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('shows the server message of a 409 quote_requires_approval', async () => {
    await clickAccept(Object.assign(new Error(REFUSAL), { status: 409, code: 'quote_requires_approval' }))
    expect(await screen.findByText(REFUSAL)).toBeInTheDocument()
    expect(screen.queryByText('sales.quotes.public.acceptFailed')).not.toBeInTheDocument()
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('shows the server message of any other refusal', async () => {
    await clickAccept(Object.assign(new Error('Quote not found.'), { status: 404 }))
    expect(await screen.findByText('Quote not found.')).toBeInTheDocument()
  })

  it('shows the generic copy for an [internal] message and reports it', async () => {
    await clickAccept(Object.assign(new Error('[internal] boom'), { status: 500 }))
    expect(await screen.findByText('sales.quotes.public.acceptFailed')).toBeInTheDocument()
    expect(screen.queryByText('[internal] boom')).not.toBeInTheDocument()
    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
  })

  it('shows the generic copy for a network failure and reports it', async () => {
    await clickAccept(new TypeError('Failed to fetch'))
    expect(await screen.findByText('sales.quotes.public.acceptFailed')).toBeInTheDocument()
    expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument()
    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
  })

  it('shows the generic copy for a server error and reports it', async () => {
    await clickAccept(Object.assign(new Error('Internal Server Error'), { status: 500 }))
    expect(await screen.findByText('sales.quotes.public.acceptFailed')).toBeInTheDocument()
    expect(screen.queryByText('Internal Server Error')).not.toBeInTheDocument()
    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
  })

  it('shows the generic copy when the server sent no message', async () => {
    await clickAccept(Object.assign(new Error('Request failed (502)'), { status: 502 }))
    expect(await screen.findByText('sales.quotes.public.acceptFailed')).toBeInTheDocument()
    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
  })

  it('keeps the recurring-quote section for recurring_quote_started', async () => {
    await clickAccept(Object.assign(new Error('Billing started'), { status: 422, code: 'recurring_quote_started' }))
    await waitFor(() => {
      expect(screen.getByText('The billing start date has passed, so this quote can no longer be accepted.')).toBeInTheDocument()
    })
    expect(screen.queryByText('Billing started')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'sales.quotes.public.acceptButton' })).not.toBeInTheDocument()
  })
})
