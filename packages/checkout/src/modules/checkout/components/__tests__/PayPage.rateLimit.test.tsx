/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import polishCheckout from '../../i18n/pl.json'

const mockReadApiResultOrThrow = jest.fn()
const mockApiCallOrThrow = jest.fn()

jest.mock('lucide-react', () => {
  const IconStub = () => null
  return new Proxy(
    { __esModule: true },
    { get: (target, prop) => (prop in target ? (target as Record<string | symbol, unknown>)[prop] : IconStub) },
  )
})

jest.mock('next/navigation', () => ({
  useParams: () => ({ slug: 'pay-rate-limit-test' }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/markdown/MarkdownContent', () => ({
  MarkdownContent: () => null,
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [] }),
  useInjectionSpotEvents: () => ({
    triggerEvent: jest.fn(async (_event: string, data: unknown) => ({ ok: true, data })),
  }),
}))

jest.mock('@open-mercato/ui/backend/injection/useRegisteredComponent', () => ({
  useRegisteredComponent: (_handle: string, fallback: React.ComponentType) => fallback,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  withScopedApiRequestHeaders: async (_headers: unknown, fn: () => Promise<unknown>) => fn(),
}))

const POLISH_DICT: Record<string, string> = polishCheckout

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: unknown) => {
    if (key in POLISH_DICT) return POLISH_DICT[key]
    return typeof fallback === 'string' ? fallback : key
  },
  useLocale: () => 'pl',
  useSupportedLocales: () => ['en', 'pl'],
}))

import { PayPage, type PayLinkPayload } from '../PayPage'

function buildPayload(overrides?: Partial<PayLinkPayload>): PayLinkPayload {
  return {
    id: 'link-rl',
    slug: 'pay-rate-limit-test',
    name: 'Test Payment Link',
    title: 'Test Payment Link',
    pricingMode: 'fixed',
    fixedPriceAmount: 25,
    fixedPriceCurrencyCode: 'PLN',
    collectCustomerDetails: false,
    gatewayProviderKey: 'mock',
    status: 'active',
    available: true,
    ...overrides,
  }
}

function createServerError(status: number, message: string): Error & { status: number; error: string } {
  const err = new Error(message) as Error & { status: number; error: string }
  err.status = status
  err.error = message
  return err
}

describe('PayPage Polish 429 and 503 server error display', () => {
  const POLISH_429_VIEW = POLISH_DICT['checkout.payPage.errors.tooManyRequests']
  const POLISH_429_SUBMIT = POLISH_DICT['checkout.payPage.errors.tooManyPaymentAttempts']
  const POLISH_429_PASSWORD = POLISH_DICT['checkout.payPage.errors.tooManyPasswordAttempts']
  const POLISH_503 = 'Usługa jest chwilowo niedostępna. Spróbuj ponownie później.'

  beforeEach(() => {
    mockReadApiResultOrThrow.mockReset()
    mockApiCallOrThrow.mockReset()
    if (typeof globalThis.Response === 'undefined') {
      Object.defineProperty(globalThis, 'Response', {
        value: class ResponseStub {},
        configurable: true,
      })
    }
    if (!globalThis.crypto) {
      Object.defineProperty(globalThis, 'crypto', {
        value: { randomUUID: () => '11111111-1111-4111-8111-111111111111' },
        configurable: true,
      })
    } else if (!globalThis.crypto.randomUUID) {
      Object.defineProperty(globalThis.crypto, 'randomUUID', {
        value: () => '11111111-1111-4111-8111-111111111111',
        configurable: true,
      })
    }
  })

  it('displays initialLoadError from a 429 SSR response without re-fetching on mount', () => {
    render(<PayPage initialPayload={null} initialLoadError={POLISH_429_VIEW} />)

    expect(screen.getByText(POLISH_429_VIEW)).toBeInTheDocument()
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
  })

  it.each([
    { status: 429, message: POLISH_429_SUBMIT },
    { status: 503, message: POLISH_503 },
  ])('displays localized Polish $status copy on submit', async ({ status, message }) => {
    mockReadApiResultOrThrow.mockRejectedValueOnce(createServerError(status, message))

    render(<PayPage initialPayload={buildPayload()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))

    await waitFor(() => {
      expect(screen.getByText(message)).toBeInTheDocument()
    })
  })

  it.each([
    { status: 429, serverError: POLISH_429_PASSWORD, expected: POLISH_429_PASSWORD },
    { status: 503, serverError: POLISH_503, expected: POLISH_503 },
    { status: 401, serverError: 'checkout.payPage.errors.password', expected: POLISH_DICT['checkout.payPage.errors.password'] },
  ])('displays localized Polish $status copy on password verification', async ({ status, serverError, expected }) => {
    mockApiCallOrThrow.mockRejectedValueOnce(createServerError(status, serverError))

    render(<PayPage initialPayload={buildPayload({ requiresPassword: true })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Kontynuuj' }))

    await waitFor(() => {
      expect(screen.getByText(expected)).toBeInTheDocument()
    })
  })

  it.each([
    { label: 'network failure', error: new TypeError('Failed to fetch') },
    { label: 'non-JSON 503', error: Object.assign(new Error('Request failed (503)'), { status: 503 }) },
  ])('falls back to localized Polish password copy on $label without leaking raw English', async ({ error }) => {
    mockApiCallOrThrow.mockRejectedValueOnce(error)

    render(<PayPage initialPayload={buildPayload({ requiresPassword: true })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Kontynuuj' }))

    await waitFor(() => {
      expect(screen.getByText(POLISH_DICT['checkout.payPage.errors.password'])).toBeInTheDocument()
    })
    expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument()
    expect(screen.queryByText('Request failed (503)')).not.toBeInTheDocument()
  })
})
