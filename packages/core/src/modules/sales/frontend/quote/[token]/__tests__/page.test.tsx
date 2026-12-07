/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import QuotePublicPage from '../page'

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
