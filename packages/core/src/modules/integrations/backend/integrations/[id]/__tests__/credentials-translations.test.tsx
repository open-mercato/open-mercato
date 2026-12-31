/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
const flashMock = jest.fn()

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/integrations/gateway_stripe',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div>{label}</div>,
  RecordNotFoundState: ({ label }: { label: string }) => <div>{label}</div>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/apiCall')
  return {
    ...actual,
    apiCall: (...args: unknown[]) => apiCallMock(...args),
    withScopedApiRequestHeaders: (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
  }
})

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn().mockResolvedValue(true), ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/custom-fields/FieldDefinitionsManager', () => {
  const ReactLocal = require('react')
  return {
    __esModule: true,
    FieldDefinitionsManager: ReactLocal.forwardRef(() => <div>Field definitions manager</div>),
  }
})
jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  __esModule: true,
  buildFormFieldFromCustomFieldDef: jest.fn(),
  buildFormFieldsFromCustomFields: jest.fn(() => []),
  fetchCustomFieldFormStructure: jest.fn(async () => ({
    fields: [],
    definitions: [],
    metadata: { items: [], fieldsetsByEntity: {}, entitySettings: {} },
  })),
}))


import IntegrationDetailPage from '../page'
import { translateCredentialFields } from '../../credential-translations'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import type { IntegrationDefinition } from '@open-mercato/shared/modules/integrations/types'
import integrationPl from '../../../../i18n/pl.json'
import { integration as gateway_tpay } from '../../../../../../../../gateway-tpay/src/modules/gateway_tpay/integration'
import gateway_tpayPl from '../../../../../../../../gateway-tpay/src/modules/gateway_tpay/i18n/pl.json'
import gateway_tpayEn from '../../../../../../../../gateway-tpay/src/modules/gateway_tpay/i18n/en.json'
import { integration as gateway_stripe } from '../../../../../../../../gateway-stripe/src/modules/gateway_stripe/integration'
import gateway_stripePl from '../../../../../../../../gateway-stripe/src/modules/gateway_stripe/i18n/pl.json'
import gateway_stripeEn from '../../../../../../../../gateway-stripe/src/modules/gateway_stripe/i18n/en.json'
import { integration as sync_akeneo } from '../../../../../../../../sync-akeneo/src/modules/sync_akeneo/integration'
import sync_akeneoPl from '../../../../../../../../sync-akeneo/src/modules/sync_akeneo/i18n/pl.json'
import sync_akeneoEn from '../../../../../../../../sync-akeneo/src/modules/sync_akeneo/i18n/en.json'

import { integration as smtp } from '../../../../../../../../channel-smtp/src/modules/channel_smtp/integration'
import smtpDe from '../../../../../../../../channel-smtp/src/modules/channel_smtp/i18n/de.json'
import smtpEn from '../../../../../../../../channel-smtp/src/modules/channel_smtp/i18n/en.json'
import smtpEs from '../../../../../../../../channel-smtp/src/modules/channel_smtp/i18n/es.json'
import smtpKo from '../../../../../../../../channel-smtp/src/modules/channel_smtp/i18n/ko.json'
import smtpPl from '../../../../../../../../channel-smtp/src/modules/channel_smtp/i18n/pl.json'

import gateway_tpayDe from '../../../../../../../../gateway-tpay/src/modules/gateway_tpay/i18n/de.json'
import gateway_tpayEs from '../../../../../../../../gateway-tpay/src/modules/gateway_tpay/i18n/es.json'
import gateway_tpayKo from '../../../../../../../../gateway-tpay/src/modules/gateway_tpay/i18n/ko.json'
import gateway_stripeDe from '../../../../../../../../gateway-stripe/src/modules/gateway_stripe/i18n/de.json'
import gateway_stripeEs from '../../../../../../../../gateway-stripe/src/modules/gateway_stripe/i18n/es.json'
import gateway_stripeKo from '../../../../../../../../gateway-stripe/src/modules/gateway_stripe/i18n/ko.json'
import sync_akeneoDe from '../../../../../../../../sync-akeneo/src/modules/sync_akeneo/i18n/de.json'
import sync_akeneoEs from '../../../../../../../../sync-akeneo/src/modules/sync_akeneo/i18n/es.json'
import sync_akeneoKo from '../../../../../../../../sync-akeneo/src/modules/sync_akeneo/i18n/ko.json'

import { integration as ChannelApns } from '../../../../../../../../channel-apns/src/modules/channel_apns/integration'
import ChannelApnsMessages from '../../../../../../../../channel-apns/src/modules/channel_apns/i18n/de.json'
import { integration as ChannelFcm } from '../../../../../../../../channel-fcm/src/modules/channel_fcm/integration'
import ChannelFcmMessages from '../../../../../../../../channel-fcm/src/modules/channel_fcm/i18n/ko.json'
import { integration as ChannelExpo } from '../../../../../../../../channel-expo/src/modules/channel_expo/integration'
import ChannelExpoMessages from '../../../../../../../../channel-expo/src/modules/channel_expo/i18n/es.json'
import { integration as CarrierInpost } from '../../../../../../../../carrier-inpost/src/modules/carrier_inpost/integration'
import CarrierInpostMessages from '../../../../../../../../carrier-inpost/src/modules/carrier_inpost/i18n/pl.json'

const dict = { ...integrationPl, ...gateway_tpayPl, ...gateway_stripePl, ...sync_akeneoPl, 'ui.webhookGuide.showDetails': 'Pokaż szczegóły' }
const version = '2026-11-19T10:00:00.000Z'

function reply(result: unknown) {
  return { ok: true, status: 200, result, response: { ok: true, status: 200, headers: new Headers() } }
}

function mockProvider(provider: IntegrationDefinition) {
  const fields = provider.credentials!.fields
  const secretFieldsConfigured = Object.fromEntries(fields.filter((field) => field.type === 'secret').map((field) => [field.key, true]))
  const credentials = Object.fromEntries(fields.map((field) => [field.key,
    field.type === 'secret' ? '__om_secret_unchanged__'
      : field.type === 'select' ? field.options[0].value
        : field.type === 'url' ? 'https://synthetic.example.test'
          : 'synthetic-client',
  ]))
  apiCallMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.includes('/api/auth/feature-check')) {
      return reply({ ok: true, granted: ['integrations.credentials.manage'], userId: 'synthetic-user' })
    }
    if (url.endsWith('/credentials')) {
      if (init?.method === 'PUT') return reply({ ok: true })
      return reply({ credentials, secretFieldsConfigured, updatedAt: version })
    }
    if (url.includes('/logs')) return reply({ items: [] })
    return reply({
      integration: provider,
      state: { isEnabled: false, apiVersion: null, reauthRequired: false, lastHealthStatus: null, lastHealthCheckedAt: null, lastHealthLatencyMs: null, enabledAt: null, updatedAt: version },
      hasCredentials: true,
      credentialsUpdatedAt: version,
      healthStatus: 'unconfigured',
      analytics: { lastActivityAt: null, totalCount: 0, errorCount: 0, errorRate: 0, dailyCounts: [] },
    })
  })
}

describe('Polish integration credential forms (#9966)', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    flashMock.mockReset()
  })

  it.each([gateway_tpay, gateway_stripe, sync_akeneo])('renders $id copy in Polish and preserves saved secrets on submit', async (provider) => {
    mockProvider(provider)
    const { container, getByText } = renderWithProviders(<IntegrationDetailPage params={{ id: provider.id }} />, { dict, locale: 'pl' })
    await waitFor(() => expect(container.querySelector('form')).not.toBeNull())
    expect(container).toHaveTextContent(dict[`${provider.id}.description` as keyof typeof dict])
    expect(container).toHaveTextContent(integrationPl[`integrations.marketplace.categories.${provider.category}` as keyof typeof integrationPl])
    expect(container).toHaveTextContent(integrationPl[`integrations.hubs.${provider.hub}` as keyof typeof integrationPl])
    for (const field of provider.credentials!.fields) {
      const element = container.querySelector(`[data-crud-field-id="${field.key}"]`)!
      expect(element).toHaveTextContent(dict[`${provider.id}.credentials.${field.key}.label` as keyof typeof dict])
      expect(element).toHaveTextContent(dict[`${provider.id}.credentials.${field.key}.helpText` as keyof typeof dict])
      if (field.type === 'secret') {
        expect(element.querySelector('input')).toHaveValue('')
        expect(element.querySelector('input')).toHaveAttribute('type', 'password')
        expect(element).toHaveTextContent(integrationPl['integrations.detail.credentials.secretConfigured'])
      }
    }
    expect(container).not.toHaveTextContent('__om_secret_unchanged__')
    if (provider.id === 'gateway_tpay') {
      const options = container.querySelectorAll('[data-crud-field-id="environment"] option')
      expect(Array.from(options).map((option) => [option.getAttribute('value'), option.textContent])).toEqual([
        ['sandbox', 'Testowe'], ['production', 'Produkcyjne'],
      ])
    }
    if (provider.id === 'gateway_stripe') {
      fireEvent.click(getByText('Pokaż szczegóły'))
      expect(container).toHaveTextContent(gateway_stripePl['gateway_stripe.credentials.webhookSecret.helpDetails.title'])
      for (const step of [0, 1, 2, 3, 4]) {
        expect(container).toHaveTextContent(gateway_stripePl[`gateway_stripe.credentials.webhookSecret.helpDetails.steps.${step}` as keyof typeof gateway_stripePl])
      }
      expect(container).toHaveTextContent('payment_intent.succeeded')
      expect(container).toHaveTextContent('/api/payment_gateways/webhook/stripe')
      expect(container).toHaveTextContent('ngrok http 3000')
    }
    await act(async () => { fireEvent.submit(container.querySelector('form')!) })
    await waitFor(() => expect(apiCallMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true))
    const [, init] = apiCallMock.mock.calls.find(([, init]) => init?.method === 'PUT')!
    const body = JSON.parse(init.body)
    expect(body.unchangedSecretFields).toEqual(provider.credentials!.fields.filter((field) => field.type === 'secret').map((field) => field.key))
    for (const key of body.unchangedSecretFields) expect(body.credentials).not.toHaveProperty(key)
    if (provider.id === 'gateway_tpay') expect(body.credentials.environment).toBe('sandbox')
  })

  it('uses the localized field name in URL validation and prevents an invalid save', async () => {
    mockProvider(sync_akeneo)
    const { container } = renderWithProviders(<IntegrationDetailPage params={{ id: 'sync_akeneo' }} />, { dict, locale: 'pl' })
    await waitFor(() => expect(container.querySelector('form')).not.toBeNull())
    fireEvent.change(container.querySelector('[data-crud-field-id="apiUrl"] input')!, { target: { value: 'invalid-synthetic-url' } })
    await act(async () => { fireEvent.submit(container.querySelector('form')!) })
    await waitFor(() => expect(container).toHaveTextContent('Pole „Adres URL Akeneo” musi zawierać prawidłowy adres URL http(s).'))
    expect(apiCallMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
  })

  it('rejects an invalid fromAddress inline before sending PUT and accepts a valid one (#5815)', async () => {
    const emailProvider: IntegrationDefinition = {
      id: 'channel_ses',
      title: 'Amazon SES',
      category: 'communication',
      credentials: {
        fields: [
          { key: 'region', label: 'AWS region', type: 'text', required: true },
          { key: 'fromAddress', label: 'From address', type: 'text', required: true },
        ],
      },
    }
    mockProvider(emailProvider)
    const { container } = renderWithProviders(<IntegrationDetailPage params={{ id: 'channel_ses' }} />, { dict, locale: 'pl' })
    await waitFor(() => expect(container.querySelector('form')).not.toBeNull())
    const fromInput = container.querySelector('[data-crud-field-id="fromAddress"] input')!
    fireEvent.change(fromInput, { target: { value: 'NOT-AN-EMAIL-1234' } })
    await act(async () => { fireEvent.submit(container.querySelector('form')!) })
    await waitFor(() => expect(container).toHaveTextContent('Pole „From address” musi zawierać prawidłowy adres e-mail.'))
    expect(apiCallMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)

    fireEvent.change(fromInput, { target: { value: 'ok@example.com' } })
    await act(async () => { fireEvent.submit(container.querySelector('form')!) })
    await waitFor(() => expect(apiCallMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true))
  })
})

const englishDict = { ...gateway_tpayEn, ...gateway_stripeEn, ...sync_akeneoEn }

it.each([gateway_tpay, gateway_stripe, sync_akeneo])('preserves $id schema and English fallback copy', (provider) => {
  const originalFields = JSON.parse(JSON.stringify(provider.credentials!.fields))
  const fields = provider.credentials!.fields
  expect(translateCredentialFields(fields, provider.id, createTranslator({}))).toEqual(originalFields)
  expect(translateCredentialFields(fields, provider.id, createTranslator(englishDict))).toEqual(originalFields)
  const localized = translateCredentialFields(fields, provider.id, createTranslator(dict))
  expect(provider.credentials!.fields).toEqual(originalFields)
  for (const field of localized) {
    const original = fields.find((candidate) => candidate.key === field.key)!
    expect(field.label).not.toBe(original.label)
    expect(field.helpText).not.toBe(original.helpText)
    expect(field.type).toBe(original.type)
    expect(field.required).toBe(original.required)
    expect(field.placeholder).toBe(original.placeholder)
    if (field.helpDetails) {
      expect(field.helpDetails.endpointPath).toBe(original.helpDetails!.endpointPath)
      expect(field.helpDetails.events).toEqual(original.helpDetails!.events)
      expect(field.helpDetails.localDevelopment!.tunnelCommand).toBe(original.helpDetails!.localDevelopment!.tunnelCommand)
      expect(field.helpDetails.localDevelopment!.publicUrlExample).toBe(original.helpDetails!.localDevelopment!.publicUrlExample)
    }
  }
})

it('uses explicit keys for secret placeholders and field names throughout the form', async () => {
  const provider: IntegrationDefinition = {
    ...gateway_stripe,
    credentials: {
      fields: [
        { key: 'example', type: 'secret', label: 'Example', labelKey: 'example.label', placeholderKey: 'example.placeholder' },
      ],
    },
  }
  mockProvider(provider)
  const { container } = renderWithProviders(<IntegrationDetailPage params={{ id: provider.id }} />, {
    dict: { ...dict, 'example.label': 'Klucz testowy', 'example.placeholder': 'Wpisz klucz' },
    locale: 'pl',
  })
  await waitFor(() => expect(container.querySelector('[data-crud-field-id="example"] input')).toHaveAttribute('placeholder', 'Wpisz klucz'))
  expect(container.querySelector('[data-crud-field-id="example"]')).toHaveTextContent('Klucz testowy')
})

const smtpDictionaries = { de: smtpDe, en: smtpEn, es: smtpEs, ko: smtpKo, pl: smtpPl }

it.each(['de', 'en', 'es', 'ko', 'pl'] as const)('renders SMTP credential controls in %s with original option values', async (locale) => {
  const messages = smtpDictionaries[locale]
  mockProvider(smtp)
  const { container } = renderWithProviders(<IntegrationDetailPage params={{ id: smtp.id }} />, { dict: messages, locale })
  const field = (key: string) => container.querySelector(`[data-crud-field-id="${key}"]`)
  await waitFor(() => expect(field('host')).toHaveTextContent(messages['channel_smtp.credentials.host.label']))
  expect(field('host')).toHaveTextContent(messages['channel_smtp.credentials.host.helpText'])
  expect(field('host')?.querySelector('input')).toHaveAttribute('placeholder', 'smtp.example.com')
  expect(field('tls')?.querySelector('option[value="starttls"]')).toHaveTextContent(messages['channel_smtp.credentials.tls.options.starttls'])
  expect(field('password')?.querySelector('input')).toHaveValue('')
})

const providerLocales = [
  { provider: gateway_tpay, locales: { de: gateway_tpayDe, es: gateway_tpayEs, ko: gateway_tpayKo } },
  { provider: gateway_stripe, locales: { de: gateway_stripeDe, es: gateway_stripeEs, ko: gateway_stripeKo } },
  { provider: sync_akeneo, locales: { de: sync_akeneoDe, es: sync_akeneoEs, ko: sync_akeneoKo } },
]

describe.each(providerLocales)('$provider.id credential translations', ({ provider, locales }) => {
  it.each(['de', 'es', 'ko'] as const)('renders localized labels, help and options in %s', async (locale) => {
    const messages: Record<string, string> = locales[locale]
    mockProvider(provider)
    const { container, getByText } = renderWithProviders(<IntegrationDetailPage params={{ id: provider.id }} />, {
      dict: { ...messages, 'ui.webhookGuide.showDetails': 'Expand' }, locale,
    })
    await waitFor(() => expect(container.querySelector('form')).not.toBeNull())
    for (const field of provider.credentials!.fields) {
      const element = container.querySelector(`[data-crud-field-id="${field.key}"]`)
      const prefix = `${provider.id}.credentials.${field.key}`
      expect(messages[`${prefix}.label`]).not.toBe(field.label)
      expect(element).toHaveTextContent(messages[`${prefix}.label`])
      if (field.helpText) {
        expect(messages[`${prefix}.helpText`]).not.toBe(field.helpText)
        expect(element).toHaveTextContent(messages[`${prefix}.helpText`])
      }
      if (field.type === 'select') {
        for (const option of field.options) {
          expect(messages[`${prefix}.options.${option.value}`]).not.toBe(option.label)
          expect(element?.querySelector(`option[value="${option.value}"]`)).toHaveTextContent(messages[`${prefix}.options.${option.value}`])
        }
      }
      if (field.helpDetails) {
        fireEvent.click(getByText('Expand'))
        for (const [index, step] of field.helpDetails.steps.entries()) {
          const translated = messages[`${prefix}.helpDetails.steps.${index}`]
          expect(translated).not.toBe(step)
          expect(container).toHaveTextContent(translated)
        }
        expect(container).toHaveTextContent(field.helpDetails.endpointPath)
      }
    }
  })
})

test.each([
  { provider: ChannelApns, locale: 'de', messages: ChannelApnsMessages, key: 'p8Key' },
  { provider: ChannelFcm, locale: 'ko', messages: ChannelFcmMessages, key: 'serviceAccountJson' },
  { provider: ChannelExpo, locale: 'es', messages: ChannelExpoMessages, key: 'accessToken' },
  { provider: CarrierInpost, locale: 'pl', messages: CarrierInpostMessages, key: 'webhookSecret' },
] as const)('renders credential guidance for $provider.id in $locale', async ({ provider, locale, messages, key }) => {
  mockProvider(provider)
  const dictionary: Record<string, string> = messages
  const { container } = renderWithProviders(<IntegrationDetailPage params={{ id: provider.id }} />, { locale, dict: dictionary })
  const prefix = `${provider.id}.credentials.${key}`
  await waitFor(() => {
    const field = container.querySelector(`[data-crud-field-id="${key}"]`)
    expect(field).toHaveTextContent(dictionary[`${prefix}.label`])
    expect(field).toHaveTextContent(dictionary[`${prefix}.helpText`])
  })
})
