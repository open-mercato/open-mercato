/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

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
  useParams: () => ({ slug: 'pay-413-test' }),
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

const TRANSLATIONS: Record<string, Record<string, string>> = {
  en: {
    'checkout.payPage.actions.payNow': 'Pay now',
    'checkout.payPage.actions.continue': 'Continue',
    'checkout.payPage.errors.payloadTooLarge':
      'Your submission is too large to send. Shorten the text in the form fields and try again.',
  },
  pl: {
    'checkout.payPage.actions.payNow': 'Zapłać teraz',
    'checkout.payPage.actions.continue': 'Kontynuuj',
    'checkout.payPage.errors.payloadTooLarge':
      'Twoje zgłoszenie jest zbyt duże, aby je wysłać. Skróć tekst w polach formularza i spróbuj ponownie.',
  },
}

let activeLocale: 'en' | 'pl' = 'en'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: unknown) => {
    const dictionary = TRANSLATIONS[activeLocale] ?? {}
    if (key in dictionary) return dictionary[key]
    return typeof fallback === 'string' ? fallback : key
  },
  useLocale: () => activeLocale,
  useSupportedLocales: () => ['en', 'pl'],
}))

import { PayPage, type PayLinkPayload } from '../PayPage'

function buildPayload(overrides?: Partial<PayLinkPayload>): PayLinkPayload {
  return {
    id: 'link-413',
    slug: 'pay-413-test',
    name: 'Test Payment Link',
    title: 'Test Payment Link',
    pricingMode: 'fixed',
    fixedPriceAmount: 25,
    fixedPriceCurrencyCode: 'USD',
    collectCustomerDetails: false,
    gatewayProviderKey: 'mock',
    status: 'active',
    available: true,
    ...overrides,
  }
}

function createPayloadTooLargeError(): Error & { status: number; error: string } {
  const err = new Error('payload_too_large') as Error & { status: number; error: string }
  err.status = 413
  err.error = 'payload_too_large'
  return err
}

describe('PayPage HTTP 413 localized error mapping', () => {
  beforeEach(() => {
    activeLocale = 'en'
    mockReadApiResultOrThrow.mockReset()
    mockApiCallOrThrow.mockReset()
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

  it('maps HTTP 413 payload_too_large on submit to localized English guidance instead of raw code', async () => {
    mockReadApiResultOrThrow.mockRejectedValueOnce(createPayloadTooLargeError())

    render(<PayPage initialPayload={buildPayload()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))

    await waitFor(() => {
      expect(
        screen.getByText('Your submission is too large to send. Shorten the text in the form fields and try again.'),
      ).toBeInTheDocument()
    })
    expect(screen.queryByText('payload_too_large')).not.toBeInTheDocument()
  })

  it('maps HTTP 413 payload_too_large on submit to localized Polish guidance', async () => {
    activeLocale = 'pl'
    mockReadApiResultOrThrow.mockRejectedValueOnce(createPayloadTooLargeError())

    render(<PayPage initialPayload={buildPayload()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))

    await waitFor(() => {
      expect(
        screen.getByText('Twoje zgłoszenie jest zbyt duże, aby je wysłać. Skróć tekst w polach formularza i spróbuj ponownie.'),
      ).toBeInTheDocument()
    })
    expect(screen.queryByText('payload_too_large')).not.toBeInTheDocument()
  })

  it('maps HTTP 413 payload_too_large on password verification to localized guidance', async () => {
    mockApiCallOrThrow.mockRejectedValueOnce(createPayloadTooLargeError())

    render(<PayPage initialPayload={buildPayload({ requiresPassword: true })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() => {
      expect(
        screen.getByText('Your submission is too large to send. Shorten the text in the form fields and try again.'),
      ).toBeInTheDocument()
    })
    expect(screen.queryByText('payload_too_large')).not.toBeInTheDocument()
  })
})
