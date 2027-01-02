/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import deDictionary from '../../i18n/de.json'
import enDictionary from '../../i18n/en.json'
import esDictionary from '../../i18n/es.json'
import koDictionary from '../../i18n/ko.json'
import plDictionary from '../../i18n/pl.json'

const mockReadApiResultOrThrow = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockRouterPush = jest.fn()

jest.mock('lucide-react', () => {
  const IconStub = () => null
  return new Proxy(
    { __esModule: true },
    { get: (target, prop) => (prop in target ? (target as Record<string | symbol, unknown>)[prop] : IconStub) },
  )
})

jest.mock('next/navigation', () => ({
  useParams: () => ({ slug: 'pay-precision-test' }),
  useRouter: () => ({ push: mockRouterPush, replace: jest.fn(), refresh: jest.fn() }),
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

const DICTIONARIES: Record<string, Record<string, string>> = {
  en: enDictionary,
  pl: plDictionary,
  de: deDictionary,
  es: esDictionary,
  ko: koDictionary,
}

let activeLocale: 'en' | 'pl' | 'de' | 'es' | 'ko' = 'pl'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: unknown, params?: Record<string, string | number>) => {
    const dictionary = DICTIONARIES[activeLocale] ?? enDictionary
    const raw = key in dictionary
      ? dictionary[key]
      : typeof fallback === 'string'
        ? fallback
        : key
    if (!params) return raw
    return raw.replace(/\{(\w+)\}/g, (_match, token) => (token in params ? String(params[token]) : `{${token}}`))
  },
  useLocale: () => activeLocale,
  useSupportedLocales: () => ['en', 'pl', 'de', 'es', 'ko'],
}))

import { PayPage, type PayLinkPayload } from '../PayPage'

function buildCustomAmountPayload(overrides?: Partial<PayLinkPayload>): PayLinkPayload {
  return {
    id: 'link-precision',
    slug: 'pay-precision-test',
    name: 'Custom Amount PLN',
    title: 'Custom Amount PLN',
    pricingMode: 'custom_amount',
    customAmountMin: 10,
    customAmountMinExact: '10',
    customAmountMax: 200,
    customAmountMaxExact: '200',
    customAmountCurrencyCode: 'PLN',
    collectCustomerDetails: false,
    gatewayProviderKey: 'mock',
    status: 'active',
    available: true,
    ...overrides,
  }
}

describe('PayPage custom amount minor-unit precision validation (#14767)', () => {
  beforeEach(() => {
    activeLocale = 'pl'
    mockReadApiResultOrThrow.mockReset()
    mockApiCallOrThrow.mockReset()
    mockRouterPush.mockReset()
    if (!globalThis.crypto) {
      Object.defineProperty(globalThis, 'crypto', {
        value: { randomUUID: () => '22222222-2222-4222-8222-222222222222' },
        configurable: true,
      })
    } else if (!globalThis.crypto.randomUUID) {
      Object.defineProperty(globalThis.crypto, 'randomUUID', {
        value: () => '22222222-2222-4222-8222-222222222222',
        configurable: true,
      })
    }
  })

  it('validates 3-decimal Polish comma input immediately, marks input invalid, hides rounded total, and blocks submit', async () => {
    render(<PayPage initialPayload={buildCustomAmountPayload()} />)

    const amountInput = screen.getByLabelText('Kwota') as HTMLInputElement
    fireEvent.change(amountInput, { target: { value: '15,999' } })

    const expectedError = 'Kwota 15,999 ma więcej miejsc po przecinku, niż obsługuje waluta PLN (2)'
    expect(amountInput).toHaveValue('15,999')
    expect(amountInput).toHaveAttribute('aria-invalid', 'true')
    expect(amountInput).toHaveAttribute('aria-describedby', 'checkout-custom-amount-error')
    expect(screen.getByText(expectedError)).toBeInTheDocument()
    expect(screen.getByText('Nieprawidłowa kwota')).toBeInTheDocument()
    expect(screen.queryByText(/16,00/)).not.toBeInTheDocument()

    fireEvent.blur(amountInput)
    expect(amountInput).toHaveValue('15,999')
    expect(amountInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(expectedError)).toBeInTheDocument()
    expect(screen.queryByText(/16,00/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))
    await waitFor(() => {
      expect(screen.getByText('Popraw zaznaczone pola i spróbuj ponownie.')).toBeInTheDocument()
    })
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
    expect(screen.queryByText(/15\.999/)).not.toBeInTheDocument()
    expect(screen.queryByText(/16,00/)).not.toBeInTheDocument()
  })

  it('formats dot-typed 15.999 with Polish decimal comma on input/blur and recovers once edited to 15,99', async () => {
    mockReadApiResultOrThrow.mockResolvedValueOnce({ transactionId: 'tx-14767' })
    render(<PayPage initialPayload={buildCustomAmountPayload()} />)

    const amountInput = screen.getByLabelText('Kwota') as HTMLInputElement
    fireEvent.change(amountInput, { target: { value: '15.999' } })

    const expectedError = 'Kwota 15,999 ma więcej miejsc po przecinku, niż obsługuje waluta PLN (2)'
    expect(amountInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(expectedError)).toBeInTheDocument()
    expect(screen.queryByText(/15\.999/)).not.toBeInTheDocument()
    expect(screen.queryByText(/16,00/)).not.toBeInTheDocument()

    fireEvent.blur(amountInput)
    expect(amountInput).toHaveValue('15,999')

    fireEvent.change(amountInput, { target: { value: '15,99' } })
    expect(amountInput).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText(expectedError)).not.toBeInTheDocument()
    expect(screen.queryByText('Nieprawidłowa kwota')).not.toBeInTheDocument()
    expect(screen.getByText(/15,99\s*zł/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))
    await waitFor(() => {
      expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)
    })
    const [, requestInit] = mockReadApiResultOrThrow.mock.calls[0]
    expect(JSON.parse(requestInit.body as string)).toMatchObject({ amount: '15.99' })
  })

  it('formats precision errors with dot separator in English and updates when locale changes', () => {
    activeLocale = 'en'
    const { rerender } = render(<PayPage initialPayload={buildCustomAmountPayload()} />)

    const amountInput = screen.getByLabelText('Amount') as HTMLInputElement
    fireEvent.change(amountInput, { target: { value: '15,999' } })

    expect(amountInput).toHaveAttribute('aria-invalid', 'true')
    expect(
      screen.getByText('Amount 15.999 has more decimal places than PLN supports (2)'),
    ).toBeInTheDocument()
    expect(screen.getByText('Invalid amount')).toBeInTheDocument()
    expect(screen.queryByText(/16\.00/)).not.toBeInTheDocument()

    activeLocale = 'pl'
    rerender(<PayPage initialPayload={buildCustomAmountPayload()} />)

    expect(screen.getByLabelText('Kwota')).toHaveValue('15,999')
    expect(
      screen.getByText('Kwota 15,999 ma więcej miejsc po przecinku, niż obsługuje waluta PLN (2)'),
    ).toBeInTheDocument()
    expect(screen.getByText('Nieprawidłowa kwota')).toBeInTheDocument()
  })

  it('validates 0-decimal currencies like JPY and still allows 18-decimal non-ISO currencies like ETH', () => {
    activeLocale = 'pl'
    const { unmount } = render(
      <PayPage
        initialPayload={buildCustomAmountPayload({
          customAmountCurrencyCode: 'JPY',
          customAmountMin: 100,
          customAmountMax: 5000,
        })}
      />,
    )

    const jpyInput = screen.getByLabelText('Kwota') as HTMLInputElement
    fireEvent.change(jpyInput, { target: { value: '1500,5' } })
    expect(jpyInput).toHaveAttribute('aria-invalid', 'true')
    expect(
      screen.getByText('Kwota 1500,5 ma więcej miejsc po przecinku, niż obsługuje waluta JPY (0)'),
    ).toBeInTheDocument()
    expect(screen.getByText('Nieprawidłowa kwota')).toBeInTheDocument()

    unmount()
    activeLocale = 'en'
    render(
      <PayPage
        initialPayload={buildCustomAmountPayload({
          customAmountCurrencyCode: 'ETH',
          customAmountMin: 0.000001,
          customAmountMinExact: '0.000001',
          customAmountMax: 10,
          customAmountMaxExact: '10',
        })}
      />,
    )

    const ethInput = screen.getByLabelText('Amount') as HTMLInputElement
    fireEvent.change(ethInput, { target: { value: '1.000000000000000001' } })
    expect(ethInput).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText('Invalid amount')).not.toBeInTheDocument()
    expect(screen.getByText(/ETH\s*1\.000000000000000001/)).toBeInTheDocument()
  })
})
