/**
 * @jest-environment jsdom
 *
 * Regression test for issue #15152.
 *
 * Invalid fields on the public checkout payment page previously rendered two
 * concentric red borders: the DS Input/PasswordInput outer wrapper's
 * `border-destructive` plus a legacy inline `boxShadow: 0 0 0 3px ...` passed
 * onto the inner `<input>` element.
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

jest.mock('lucide-react', () => {
  const IconStub = () => null
  return new Proxy(
    { __esModule: true },
    { get: (target, prop) => (prop in target ? (target as Record<string | symbol, unknown>)[prop] : IconStub) },
  )
})

jest.mock('next/navigation', () => ({
  useParams: () => ({ slug: 'invalid-border-test' }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/markdown/MarkdownContent', () => ({
  MarkdownContent: ({ body }: { body?: string }) => <div>{body}</div>,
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

const apiCallOrThrowMock = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: async (_headers: unknown, fn: () => Promise<unknown>) => fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : _key),
  useLocale: () => 'en',
  useSupportedLocales: () => ['en'],
}))

import {
  PayPage,
  PayPageCustomerForm,
  PayPagePricing,
  type PayLinkPayload,
  type PayPageThemeTokens,
} from '../PayPage'

function buildThemeTokens(mode: 'light' | 'dark'): PayPageThemeTokens {
  return {
    mode,
    accent: '#1E3A8A',
    accentSecondary: '#F59E0B',
    accentContrast: '#FFFFFF',
    text: mode === 'dark' ? '#F8FAFC' : '#111827',
    mutedText: mode === 'dark' ? '#CBD5E1' : '#6B7280',
    pageBackground: mode === 'dark' ? '#0B1020' : '#F5EFE6',
    shellBackground: mode === 'dark' ? '#020617' : '#FFFDF8',
    surface: mode === 'dark' ? '#111827' : '#FFFFFF',
    surfaceMuted: mode === 'dark' ? '#1E293B' : '#F5EFE6',
    surfaceStrong: mode === 'dark' ? '#1E293B' : '#E2E8F0',
    border: 'rgba(15, 23, 42, 0.14)',
    borderStrong: 'rgba(15, 23, 42, 0.22)',
    shadow: 'none',
    accentShadow: 'none',
    heroBackground: '#FFFFFF',
    errorText: mode === 'dark' ? '#FCA5A5' : '#B91C1C',
    errorBorder: mode === 'dark' ? '#F87171' : '#DC2626',
    errorSurface: 'rgba(220, 38, 38, 0.08)',
    errorSurfaceStrong: 'rgba(220, 38, 38, 0.12)',
    errorRing: 'rgba(220, 38, 38, 0.18)',
  }
}

function buildCustomerPayload(themeMode: 'light' | 'dark'): PayLinkPayload {
  return {
    id: `link-invalid-${themeMode}`,
    slug: `invalid-border-${themeMode}`,
    name: 'Checkout Border Test',
    title: 'Checkout Border Test',
    pricingMode: 'custom_amount',
    customAmountCurrencyCode: 'USD',
    customAmountMin: 10,
    customAmountMax: 500,
    collectCustomerDetails: true,
    customerFieldsSchema: [
      { key: 'firstName', label: 'First name', kind: 'text', required: true },
      { key: 'lastName', label: 'Last name', kind: 'text', required: true },
      { key: 'email', label: 'Email', kind: 'text', required: true },
      { key: 'notes', label: 'Notes', kind: 'multiline', required: true },
      {
        key: 'country',
        label: 'Country',
        kind: 'select',
        required: true,
        options: [{ value: 'US', label: 'United States' }],
      },
      { key: 'consent', label: 'Confirm buyer details', kind: 'boolean', required: true },
    ],
    gatewayProviderKey: 'mock',
    status: 'active',
    available: true,
    themeMode,
  }
}

describe('PayPage invalid field single red border (issue #15152)', () => {
  beforeEach(() => {
    apiCallOrThrowMock.mockReset()
  })

  it.each(['light', 'dark'] as const)(
    'renders one outer DS error border and no inner box-shadow or inline border on invalid customer fields in %s theme',
    (mode) => {
      const payload = buildCustomerPayload(mode)
      render(
        <PayPageCustomerForm
          payload={payload}
          customerData={{}}
          fieldErrors={{
            'customerData.firstName': 'Enter First name.',
            'customerData.lastName': 'Enter Last name.',
            'customerData.email': 'Enter Email.',
            'customerData.notes': 'Enter Notes.',
            'customerData.country': 'Enter Country.',
            'customerData.consent': 'Must confirm buyer details.',
          }}
          inputsLocked={false}
          onFieldChange={jest.fn()}
          translateValidationMessage={(message) => message ?? ''}
          themeTokens={buildThemeTokens(mode)}
        />,
      )

      for (const id of ['checkout-customer-firstName', 'checkout-customer-lastName', 'checkout-customer-email']) {
        const input = document.getElementById(id) as HTMLInputElement | null
        expect(input).not.toBeNull()
        expect(input).toHaveAttribute('aria-invalid', 'true')
        expect(input).toHaveAttribute('aria-describedby', `${id}-error`)
        expect(input?.style.boxShadow).toBe('')
        expect(input?.style.borderColor).toBe('')
        expect(input?.style.background).toBe('')
        expect(input?.className).toContain('border-0')
        expect(input?.className).toContain('bg-transparent')

        const wrapper = input?.closest('[data-slot="input-wrapper"]') as HTMLElement | null
        expect(wrapper).not.toBeNull()
        expect(wrapper?.className).toContain('has-[input[aria-invalid=true]]:border-destructive')
        expect(wrapper?.className).toContain('has-[input[aria-invalid=true]]:focus-within:border-destructive')
        expect(wrapper?.className).toContain('focus-within:shadow-focus')
        expect(wrapper?.style.boxShadow).toBe('')
      }

      const textarea = document.getElementById('checkout-customer-notes') as HTMLTextAreaElement | null
      expect(textarea).not.toBeNull()
      expect(textarea).toHaveAttribute('aria-invalid', 'true')
      expect(textarea).toHaveAttribute('aria-describedby', 'checkout-customer-notes-error')
      expect(textarea?.style.boxShadow).toBe('')
      expect(textarea?.style.borderColor).toBe('')
      expect(textarea?.className).toContain('aria-[invalid=true]:border-destructive')
      expect(textarea?.className).toContain('focus-visible:shadow-focus')

      const selectTrigger = document.getElementById('checkout-customer-country') as HTMLButtonElement | null
      expect(selectTrigger).not.toBeNull()
      expect(selectTrigger).toHaveAttribute('aria-invalid', 'true')
      expect(selectTrigger).toHaveAttribute('aria-describedby', 'checkout-customer-country-error')
      expect(selectTrigger?.style.boxShadow).toBe('')
      expect(selectTrigger?.style.borderColor).toBe('')
      expect(selectTrigger?.className).toContain('aria-[invalid=true]:border-destructive')
      expect(selectTrigger?.className).toContain('focus-visible:shadow-focus')

      const booleanLabel = screen.getByText(/^Confirm buyer details/).closest('label') as HTMLLabelElement | null
      expect(booleanLabel).not.toBeNull()
      expect(booleanLabel?.style.boxShadow).toBe('')
      expect(booleanLabel?.style.borderColor).not.toBe('')

      const checkbox = screen.getByRole('checkbox')
      expect(checkbox).toHaveAttribute('aria-invalid', 'true')
      expect(checkbox).toHaveAttribute('aria-describedby', 'checkout-customer-consent-error')
    },
  )

  it('omits aria-invalid on valid fields and preserves disabled state when inputsLocked is true', () => {
    const payload = buildCustomerPayload('dark')
    render(
      <PayPageCustomerForm
        payload={payload}
        customerData={{}}
        fieldErrors={{}}
        inputsLocked={true}
        onFieldChange={jest.fn()}
        translateValidationMessage={(message) => message ?? ''}
        themeTokens={buildThemeTokens('dark')}
      />,
    )

    const firstName = document.getElementById('checkout-customer-firstName') as HTMLInputElement
    expect(firstName).toBeDisabled()
    expect(firstName).not.toHaveAttribute('aria-invalid')
    expect(firstName.closest('[data-slot="input-wrapper"]')?.className).toContain('light')
    expect(firstName.closest('[data-slot="input-wrapper"]')?.className).toContain('has-[input:disabled]:bg-bg-disabled')

    const textarea = document.getElementById('checkout-customer-notes') as HTMLTextAreaElement
    expect(textarea).toBeDisabled()
    expect(textarea).not.toHaveAttribute('aria-invalid')

    const selectTrigger = document.getElementById('checkout-customer-country') as HTMLButtonElement
    expect(selectTrigger).toBeDisabled()
    expect(selectTrigger).not.toHaveAttribute('aria-invalid')

    const checkbox = screen.getByRole('checkbox')
    expect(checkbox).toBeDisabled()
    expect(checkbox).not.toHaveAttribute('aria-invalid')
  })

  it('sets aria-invalid and omits inner box-shadow on invalid custom amount input', () => {
    const payload = buildCustomerPayload('light')
    render(
      <PayPagePricing
        payload={payload}
        amount={null}
        amountExact={null}
        selectedPriceItemId={null}
        fieldErrors={{ amount: 'Enter an amount.' }}
        inputsLocked={false}
        formatAmount={(value, code) => `${code ?? ''} ${value ?? ''}`.trim()}
        onAmountChange={jest.fn()}
        onPriceItemSelect={jest.fn()}
        translateValidationMessage={(message) => message ?? ''}
        themeTokens={buildThemeTokens('light')}
      />,
    )

    const amountInput = screen.getByLabelText('Amount') as HTMLInputElement
    expect(amountInput).toHaveAttribute('id', 'checkout-custom-amount')
    expect(amountInput).toHaveAttribute('aria-invalid', 'true')
    expect(amountInput).toHaveAttribute('aria-describedby', 'checkout-custom-amount-error')
    expect(amountInput.style.boxShadow).toBe('')
    expect(amountInput.style.borderColor).toBe('')

    const wrapper = amountInput.closest('[data-slot="input-wrapper"]') as HTMLElement | null
    expect(wrapper).not.toBeNull()
    expect(wrapper?.className).toContain('has-[input[aria-invalid=true]]:border-destructive')
  })

  it('sets aria-invalid and omits inner box-shadow on invalid password gate input', async () => {
    apiCallOrThrowMock.mockRejectedValueOnce(new Error('Invalid password'))

    render(
      <PayPage
        initialPayload={{
          ...buildCustomerPayload('dark'),
          requiresPassword: true,
        }}
      />,
    )

    const passwordInput = screen.getByLabelText('Password') as HTMLInputElement
    expect(passwordInput).toHaveAttribute('id', 'checkout-pay-password')
    expect(passwordInput).not.toHaveAttribute('aria-invalid')

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() => {
      expect(passwordInput).toHaveAttribute('aria-invalid', 'true')
    })
    expect(passwordInput).toHaveAttribute('aria-describedby', 'checkout-pay-password-error')
    expect(passwordInput.style.boxShadow).toBe('')
    expect(passwordInput.style.borderColor).toBe('')

    const wrapper = passwordInput.closest('[data-slot="password-input-wrapper"]') as HTMLElement | null
    expect(wrapper).not.toBeNull()
    expect(wrapper?.className).toContain('has-[input[aria-invalid=true]]:border-destructive')
  })
})
