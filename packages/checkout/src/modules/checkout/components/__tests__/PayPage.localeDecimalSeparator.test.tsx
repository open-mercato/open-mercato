/**
 * @jest-environment jsdom
 *
 * Regression test for issue #9430 (public pay page custom amount input):
 * under Polish locale, typing a decimal comma (e.g. "150,5", "15,99") into the
 * custom_amount input must preserve the comma, display the locale-formatted
 * amount, and submit the exact decimal value ("150.5" / "15.99") rather than
 * dropping the comma ("1505") or silently turning invalid text into 0.
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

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
  useParams: () => ({ slug: 'pay-9430-custom' }),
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

const TRANSLATIONS: Record<string, Record<string, string>> = {
  en: {
    'checkout.payPage.actions.payNow': 'Pay now',
    'checkout.payPage.fields.customAmount': 'Amount',
    'checkout.payPage.summary.awaitingSelection': 'Select an amount',
    'checkout.payPage.validation.amountRequired': 'Enter an amount to continue.',
    'checkout.payPage.validation.amountMin': 'Enter at least {amount}.',
    'checkout.payPage.validation.amountMax': 'Enter no more than {amount}.',
    'checkout.payPage.validation.fixErrors': 'Check the highlighted fields and try again.',
    'checkout.validation.common.invalidNumber': 'Enter a valid number.',
  },
  pl: {
    'checkout.payPage.actions.payNow': 'Zapłać teraz',
    'checkout.payPage.fields.customAmount': 'Kwota',
    'checkout.payPage.summary.awaitingSelection': 'Wybierz kwotę',
    'checkout.payPage.validation.amountRequired': 'Podaj kwotę, aby kontynuować.',
    'checkout.payPage.validation.amountMin': 'Podaj co najmniej {amount}.',
    'checkout.payPage.validation.amountMax': 'Podaj nie więcej niż {amount}.',
    'checkout.payPage.validation.fixErrors': 'Popraw zaznaczone pola i spróbuj ponownie.',
    'checkout.validation.common.invalidNumber': 'Wpisz prawidłową liczbę.',
  },
}

let activeLocale: 'en' | 'pl' = 'pl'

function formatTemplate(template: string, params?: Record<string, unknown>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(params[key] ?? `{${key}}`))
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: unknown, params?: Record<string, unknown>) => {
    const dictionary = TRANSLATIONS[activeLocale] ?? {}
    const resolved = key in dictionary
      ? dictionary[key]
      : typeof fallback === 'string'
        ? fallback
        : key
    return formatTemplate(resolved, params)
  },
  useLocale: () => activeLocale,
  useSupportedLocales: () => ['en', 'pl'],
}))

import { PayPage, type PayLinkPayload } from '../PayPage'

function buildCustomAmountPayload(overrides?: Partial<PayLinkPayload>): PayLinkPayload {
  return {
    id: 'link-9430',
    slug: 'pay-9430-custom',
    name: 'Custom Amount Link',
    title: 'Custom Amount Link',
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

function typeSequentially(input: HTMLInputElement, text: string) {
  for (const char of text) {
    fireEvent.change(input, { target: { value: input.value + char } })
  }
}

describe('PayPage custom_amount Polish decimal comma handling (issue #9430)', () => {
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

  it('uses text/decimal input, keeps Polish comma while typing sequentially, and submits exact decimal amount', async () => {
    mockReadApiResultOrThrow.mockResolvedValueOnce({ transactionId: 'txn-150-5' })

    render(<PayPage initialPayload={buildCustomAmountPayload()} />)

    const amountInput = screen.getByLabelText('Kwota') as HTMLInputElement
    expect(amountInput.type).toBe('text')
    expect(amountInput.inputMode).toBe('decimal')

    typeSequentially(amountInput, '150,5')
    expect(amountInput.value).toBe('150,5')

    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))

    await waitFor(() => {
      expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)
    })
    const [endpoint, init] = mockReadApiResultOrThrow.mock.calls[0]
    expect(endpoint).toBe('/api/checkout/pay/pay-9430-custom/submit')
    expect(JSON.parse(init.body)).toMatchObject({ amount: '150.5' })
  })

  it('keeps trailing zero after comma intact while typing 15,05 and submits 15.05', async () => {
    mockReadApiResultOrThrow.mockResolvedValueOnce({ transactionId: 'txn-15-05' })

    render(<PayPage initialPayload={buildCustomAmountPayload()} />)

    const amountInput = screen.getByLabelText('Kwota') as HTMLInputElement
    typeSequentially(amountInput, '15,05')
    expect(amountInput.value).toBe('15,05')

    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))

    await waitFor(() => {
      expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)
    })
    expect(JSON.parse(mockReadApiResultOrThrow.mock.calls[0][1].body)).toMatchObject({ amount: '15.05' })
  })

  it('accepts dot input in Polish locale, redisplays with comma on blur, and submits exact decimal', async () => {
    mockReadApiResultOrThrow.mockResolvedValueOnce({ transactionId: 'txn-15-99' })

    render(<PayPage initialPayload={buildCustomAmountPayload()} />)

    const amountInput = screen.getByLabelText('Kwota') as HTMLInputElement
    typeSequentially(amountInput, '15.99')
    expect(amountInput.value).toBe('15.99')

    fireEvent.blur(amountInput)
    expect(amountInput.value).toBe('15,99')

    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))

    await waitFor(() => {
      expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)
    })
    expect(JSON.parse(mockReadApiResultOrThrow.mock.calls[0][1].body)).toMatchObject({ amount: '15.99' })
  })

  it('rejects invalid text without turning it into 0 or submitting, and shows required error when cleared', async () => {
    render(<PayPage initialPayload={buildCustomAmountPayload()} />)

    const amountInput = screen.getByLabelText('Kwota') as HTMLInputElement
    fireEvent.change(amountInput, { target: { value: '15,99abc' } })
    fireEvent.blur(amountInput)
    expect(amountInput.value).toBe('15,99abc')
    expect(screen.getByText('Wybierz kwotę')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))
    await waitFor(() => {
      expect(screen.getByText('Wpisz prawidłową liczbę.')).toBeInTheDocument()
    })
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()

    fireEvent.change(amountInput, { target: { value: '' } })
    expect(amountInput.value).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))
    await waitFor(() => {
      expect(screen.getByText('Podaj kwotę, aby kontynuować.')).toBeInTheDocument()
    })
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
  })

  it('validates min and max bounds for Polish comma decimals without submitting', async () => {
    render(<PayPage initialPayload={buildCustomAmountPayload()} />)

    const amountInput = screen.getByLabelText('Kwota') as HTMLInputElement
    typeSequentially(amountInput, '5,5')
    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))
    await waitFor(() => {
      expect(amountInput).toHaveAttribute('aria-invalid', 'true')
      expect(screen.getByText(/Podaj co najmniej/)).toBeInTheDocument()
    })
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()

    fireEvent.change(amountInput, { target: { value: '250,5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Zapłać teraz' }))
    await waitFor(() => {
      expect(screen.getByText(/Podaj nie więcej niż/)).toBeInTheDocument()
    })
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
  })

  it('reformats the entered custom amount when switching between English and Polish locales', () => {
    activeLocale = 'en'
    const payload = buildCustomAmountPayload()
    const { rerender } = render(<PayPage initialPayload={payload} />)

    const amountInput = screen.getByLabelText('Amount') as HTMLInputElement
    typeSequentially(amountInput, '15.99')
    expect(amountInput.value).toBe('15.99')

    activeLocale = 'pl'
    rerender(<PayPage initialPayload={payload} />)
    expect((screen.getByLabelText('Kwota') as HTMLInputElement).value).toBe('15,99')
  })
})
