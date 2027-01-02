import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { checkRateLimit, getClientIp } from '@open-mercato/shared/lib/ratelimit/helpers'
import polishCheckout from '../../../../../i18n/pl.json'
import { POST } from '../route'

const LINK_ID = '11111111-1111-4111-8111-111111111111'
const TRANSACTION_ID = '22222222-2222-4222-8222-222222222222'
const GATEWAY_TRANSACTION_ID = '33333333-3333-4333-8333-333333333333'
const ORGANIZATION_ID = '44444444-4444-4444-8444-444444444444'
const TENANT_ID = '55555555-5555-4555-8555-555555555555'

const mockCreatePaymentSession = jest.fn()
const mockCommandExecute = jest.fn()
const mockEmFindOne = jest.fn()
const mockCurrencyDecimalPlaces = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  checkRateLimit: jest.fn(),
  getClientIp: jest.fn(),
  RATE_LIMIT_FALLBACK_KEY: 'global',
  RATE_LIMIT_UNAVAILABLE_KEY: 'api.errors.rateLimitUnavailable',
  RATE_LIMIT_UNAVAILABLE_FALLBACK: 'Service temporarily unavailable. Please try again later.',
}))

jest.mock('../../../../../events', () => ({
  emitCheckoutEvent: jest.fn(async () => undefined),
}))

function createLink() {
  return {
    id: LINK_ID,
    name: 'Donation',
    title: 'Donation',
    slug: 'donate',
    status: 'active',
    pricingMode: 'custom_amount',
    customAmountMin: '1.00',
    customAmountMax: '100.00',
    customAmountCurrencyCode: 'USD',
    gatewayProviderKey: 'test_gateway',
    gatewaySettings: null,
    legalDocuments: null,
    collectCustomerDetails: false,
    customerFieldsSchema: [],
    organizationId: ORGANIZATION_ID,
    tenantId: TENANT_ID,
    templateId: null,
  }
}

function createTransaction(overrides: Record<string, unknown> = {}) {
  return {
    id: TRANSACTION_ID,
    linkId: LINK_ID,
    status: 'pending',
    amount: '25.00',
    currencyCode: 'USD',
    gatewayTransactionId: null,
    paymentStatus: null,
    organizationId: ORGANIZATION_ID,
    tenantId: TENANT_ID,
    ...overrides,
  }
}

describe('POST /api/checkout/pay/[slug]/submit', () => {
  const originalAppUrl = process.env.APP_URL
  const originalPublicAppUrl = process.env.NEXT_PUBLIC_APP_URL

  afterEach(() => {
    if (originalAppUrl === undefined) delete process.env.APP_URL
    else process.env.APP_URL = originalAppUrl
    if (originalPublicAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL
    else process.env.NEXT_PUBLIC_APP_URL = originalPublicAppUrl
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockCurrencyDecimalPlaces.mockResolvedValue(null)
    process.env.APP_URL = 'https://merchant.example'
    delete process.env.NEXT_PUBLIC_APP_URL

    ;(checkRateLimit as jest.Mock).mockResolvedValue(null)
    ;(getClientIp as jest.Mock).mockReturnValue('127.0.0.1')
    jest.mocked(resolveTranslations).mockResolvedValue({
      locale: 'en',
      dict: {},
      t: createTranslator({}),
      translate: createFallbackTranslator({}),
    })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rateLimiterService') return { trustProxyDepth: 0 }
        if (name === 'em') return { findOne: mockEmFindOne }
        if (name === 'commandBus') return { execute: mockCommandExecute }
        if (name === 'currencyPrecisionService') return { getDecimalPlaces: mockCurrencyDecimalPlaces }
        if (name === 'paymentGatewayService') {
          return { createPaymentSession: mockCreatePaymentSession }
        }
        throw new Error(`Unknown dependency: ${name}`)
      },
    })
    mockCreatePaymentSession.mockResolvedValue({
      transaction: {
        id: GATEWAY_TRANSACTION_ID,
        unifiedStatus: 'pending',
      },
    })
    mockCommandExecute.mockResolvedValue({ result: { ok: true } })
    mockEmFindOne.mockResolvedValue({
      id: GATEWAY_TRANSACTION_ID,
      providerKey: 'test_gateway',
      redirectUrl: 'https://payments.example/session',
      gatewayMetadata: {
        clientSession: {
          type: 'redirect',
          redirectUrl: 'https://payments.example/session',
        },
      },
    })
  })

  describe('provider amount precision', () => {
    async function submitAmount(amount: string) {
      return POST(new Request('https://merchant.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'precision-check-key-1234',
          origin: 'https://merchant.example',
        },
        body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount }),
      }), { params: { slug: 'donate' } })
    }

    it('rejects configured USD precision above the provider unit before reserving a transaction', async () => {
      mockCurrencyDecimalPlaces.mockResolvedValue(4)
      ;(findOneWithDecryption as jest.Mock)
        .mockResolvedValueOnce({ ...createLink(), pricingMode: 'fixed', fixedPriceAmount: '10.0051', fixedPriceCurrencyCode: 'USD' })
        .mockResolvedValueOnce(null)

      const response = await submitAmount('10.0051')

      expect(response.status).toBe(400)
      expect(mockCommandExecute).not.toHaveBeenCalled()
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
    })

    it('rejects a replayed stored amount even when the newly submitted amount is valid', async () => {
      mockCurrencyDecimalPlaces.mockResolvedValue(4)
      ;(findOneWithDecryption as jest.Mock)
        .mockResolvedValueOnce(createLink())
        .mockResolvedValueOnce(createTransaction({ amount: '10.0051' }))

      const response = await submitAmount('10.01')

      expect(response.status).toBe(400)
      expect(mockCommandExecute).not.toHaveBeenCalled()
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
    })

    it('rejects an over-precise USD amount even when tenant precision is 2', async () => {
      mockCurrencyDecimalPlaces.mockResolvedValue(2)
      ;(findOneWithDecryption as jest.Mock)
        .mockResolvedValueOnce({ ...createLink(), customAmountCurrencyCode: 'USD' })
        .mockResolvedValueOnce(null)

      const response = await submitAmount('10.0051')

      expect(response.status).toBe(400)
      expect(mockCommandExecute).not.toHaveBeenCalled()
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
    })

    it.each([
      { currencyCode: 'USD', decimalPlaces: 4, amount: '10.01', storedAmount: '10.01' },
      { currencyCode: 'ETH', decimalPlaces: 18, amount: '1.123456789012345678', storedAmount: '1.123456789012345678' },
    ])('accepts $currencyCode amount $amount within the currency precision', async ({ currencyCode, decimalPlaces, amount, storedAmount }) => {
      mockCurrencyDecimalPlaces.mockResolvedValue(decimalPlaces)
      const transaction = createTransaction({ currencyCode, amount: storedAmount })
      ;(findOneWithDecryption as jest.Mock)
        .mockResolvedValueOnce({ ...createLink(), customAmountCurrencyCode: currencyCode })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(transaction)
        .mockResolvedValueOnce({ ...transaction, gatewayTransactionId: GATEWAY_TRANSACTION_ID })
      mockCommandExecute.mockResolvedValue({ result: { id: TRANSACTION_ID } })

      const response = await submitAmount(amount)

      expect(response.status).toBe(201)
      expect(mockCommandExecute).toHaveBeenCalledWith('checkout.transaction.create', expect.anything())
      expect(mockCreatePaymentSession).toHaveBeenCalledWith(expect.objectContaining({ currencyCode, amountExact: storedAmount }))
    })

    it('preserves exact amounts while ignoring undeclared invalid payer fields', async () => {
      mockCurrencyDecimalPlaces.mockResolvedValue(18)
      const amount = '1.123456789012345678'
      const transaction = createTransaction({ currencyCode: 'ETH', amount })
      ;(findOneWithDecryption as jest.Mock)
        .mockResolvedValueOnce({ ...createLink(), customAmountCurrencyCode: 'ETH', collectCustomerDetails: true, customerFieldsSchema: [{ key: 'custom' }] })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(transaction)
        .mockResolvedValueOnce({ ...transaction, gatewayTransactionId: GATEWAY_TRANSACTION_ID })
      mockCommandExecute.mockResolvedValue({ result: { id: TRANSACTION_ID } })

      const response = await POST(new Request('https://merchant.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'exact-filtered-key-123456', origin: 'https://merchant.example' },
        body: JSON.stringify({ customerData: { email: 'invalid', custom: 'kept' }, amount }),
      }), { params: { slug: 'donate' } })

      expect(response.status).toBe(201)
      expect(mockCommandExecute).toHaveBeenCalledWith('checkout.transaction.create', expect.objectContaining({
        input: expect.objectContaining({ customerData: { custom: 'kept' } }),
      }))
      expect(mockCreatePaymentSession).toHaveBeenCalledWith(expect.objectContaining({ amountExact: amount }))
    })
  })

  it.each([
    { label: 'an unknown slug', link: null },
    { label: 'a simple checkout link', link: { ...createLink(), checkoutType: 'simple_checkout' } },
  ])('answers the not-found 404 for $label without creating a transaction', async ({ link }) => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(link)

    const response = await POST(new Request('https://merchant.example/api/checkout/pay/donate/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': 'simple-checkout-key-123456', origin: 'https://merchant.example' },
      body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 10 }),
    }), { params: { slug: 'donate' } })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Payment link not found' })
    expect(mockCommandExecute).not.toHaveBeenCalled()
    expect(mockCreatePaymentSession).not.toHaveBeenCalled()
  })

  it('uses the stored transaction amount when replaying an idempotency key before gateway session creation', async () => {
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce(createLink())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction({ gatewayTransactionId: GATEWAY_TRANSACTION_ID }))

    const response = await POST(
      new Request('https://merchant.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'replay-key-123456',
          origin: 'https://merchant.example',
        },
        body: JSON.stringify({
          customerData: {},
          acceptedLegalConsents: {},
          amount: 1,
        }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(201)
    expect(mockCommandExecute).not.toHaveBeenCalledWith(
      'checkout.transaction.create',
      expect.anything(),
    )
    expect(mockCreatePaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: TRANSACTION_ID,
        amount: 25,
        currencyCode: 'USD',
        idempotencyKey: 'replay-key-123456',
      }),
    )
  })

  it('forwards the collected payer email and name to the gateway session metadata', async () => {
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce({ ...createLink(), collectCustomerDetails: true, customerFieldsSchema: [
        { key: 'email' }, { key: 'firstName' }, { key: 'lastName' },
      ] })
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction({ gatewayTransactionId: GATEWAY_TRANSACTION_ID }))

    const response = await POST(
      new Request('https://merchant.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'payer-key-1234567890',
          origin: 'https://merchant.example',
        },
        body: JSON.stringify({
          customerData: { email: ' jan@example.com ', firstName: 'Jan', lastName: ' Kowalski ' },
          acceptedLegalConsents: {},
          amount: 1,
        }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(201)
    expect(mockCreatePaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: {
          checkoutLinkId: LINK_ID,
          checkoutSlug: 'donate',
          customerEmail: 'jan@example.com',
          customerName: 'Jan Kowalski',
        },
      }),
    )
  })

  it('drops undeclared customer fields before persistence and gateway metadata', async () => {
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce({ ...createLink(), collectCustomerDetails: true, customerFieldsSchema: [{ key: 'custom' }] })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction({ gatewayTransactionId: GATEWAY_TRANSACTION_ID }))
    mockCommandExecute.mockResolvedValueOnce({ result: { id: TRANSACTION_ID } })
    const response = await POST(new Request('https://merchant.example/api/checkout/pay/donate/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': 'filtered-key-123456', origin: 'https://merchant.example' },
      body: JSON.stringify({ customerData: {
        email: 'invalid', firstName: 'Injected'.repeat(20), lastName: 'Name', phone: '+123456789', custom: 'kept', unexpected: true,
      }, amount: 1 }),
    }), { params: { slug: 'donate' } })
    expect(response.status).toBe(201)
    expect(mockCommandExecute).toHaveBeenCalledWith('checkout.transaction.create', expect.objectContaining({
      input: expect.objectContaining({ customerData: { custom: 'kept' }, firstName: null, lastName: null, email: null, phone: null }),
    }))
    expect(mockCreatePaymentSession).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { checkoutLinkId: LINK_ID, checkoutSlug: 'donate' },
    }))
  })

  it('returns all declared field errors with 422 before creating a transaction or gateway session', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce({
      ...createLink(), collectCustomerDetails: true, customerFieldsSchema: [
        { key: 'email' }, { key: 'phone' }, { key: 'firstName' },
      ],
    })
    const response = await POST(new Request('https://merchant.example/api/checkout/pay/donate/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': 'invalid-email-123456', origin: 'https://merchant.example' },
      body: JSON.stringify({ customerData: { email: 'invalid', phone: 'invalid', firstName: 'A'.repeat(101) }, amount: 1 }),
    }), { params: { slug: 'donate' } })
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual(expect.objectContaining({
      fieldErrors: {
        'customerData.email': 'checkout.payPage.validation.invalidEmail',
        'customerData.phone': 'checkout.payPage.validation.invalidPhone',
        'customerData.firstName': 'checkout.payPage.validation.nameTooLong',
      },
    }))
    expect(mockCommandExecute).not.toHaveBeenCalled()
    expect(mockCreatePaymentSession).not.toHaveBeenCalled()
  })

  it('returns localized invalidName errors for non-string declared names', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce({
      ...createLink(), collectCustomerDetails: true, customerFieldsSchema: [
        { key: 'firstName' }, { key: 'lastName' },
      ],
    })
    const response = await POST(new Request('https://merchant.example/api/checkout/pay/donate/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': 'invalid-name-type-1234', origin: 'https://merchant.example' },
      body: JSON.stringify({ customerData: { firstName: 123, lastName: { nested: true } }, amount: 1 }),
    }), { params: { slug: 'donate' } })
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual(expect.objectContaining({
      fieldErrors: {
        'customerData.firstName': 'checkout.payPage.validation.invalidName',
        'customerData.lastName': 'checkout.payPage.validation.invalidName',
      },
    }))
    expect(mockCommandExecute).not.toHaveBeenCalled()
    expect(mockCreatePaymentSession).not.toHaveBeenCalled()
  })

  it.each([
    { email: { toString: null }, phone: 'invalid' },
    { email: 'invalid', phone: { toString: null } },
  ])('returns combined 422 errors for structured customer values: %p', async (customerData) => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce({
      ...createLink(), collectCustomerDetails: true, customerFieldsSchema: [
        { key: 'email' }, { key: 'phone' }, { key: 'firstName' }, { key: 'lastName' },
      ],
    })
    const response = await POST(new Request('https://merchant.example/api/checkout/pay/donate/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': 'structured-email-123456', origin: 'https://merchant.example' },
      body: JSON.stringify({ customerData: { ...customerData, firstName: 'Jan', lastName: 'Kowalski' }, amount: 1 }),
    }), { params: { slug: 'donate' } })

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual(expect.objectContaining({
      fieldErrors: {
        'customerData.email': 'checkout.payPage.validation.invalidEmail',
        'customerData.phone': 'checkout.payPage.validation.invalidPhone',
      },
    }))
    expect(mockCommandExecute).not.toHaveBeenCalled()
    expect(mockCreatePaymentSession).not.toHaveBeenCalled()
  })

  it.each([
    { company: [] }, { company: {} }, { company: { toString: null } },
  ])('rejects unsupported required custom field values: %p', async ({ company }) => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce({
      ...createLink(), collectCustomerDetails: true,
      customerFieldsSchema: [{ key: 'company', kind: 'text', required: true }],
    })
    const response = await POST(new Request('https://merchant.example/api/checkout/pay/donate/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': 'required-company-123456', origin: 'https://merchant.example' },
      body: JSON.stringify({ customerData: { company }, amount: 1 }),
    }), { params: { slug: 'donate' } })

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual(expect.objectContaining({
      fieldErrors: { 'customerData.company': 'checkout.payPage.validation.requiredField' },
    }))
    expect(mockCommandExecute).not.toHaveBeenCalled()
    expect(mockCreatePaymentSession).not.toHaveBeenCalled()
  })

  it('omits payer metadata when the link does not collect customer details', async () => {
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce(createLink())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction({ gatewayTransactionId: GATEWAY_TRANSACTION_ID }))

    const response = await POST(
      new Request('https://merchant.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'nopayer-key-1234567',
          origin: 'https://merchant.example',
        },
        body: JSON.stringify({
          customerData: { email: 'jan@example.com', firstName: 'Jan' },
          acceptedLegalConsents: {},
          amount: 1,
        }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(201)
    expect(mockCreatePaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { checkoutLinkId: LINK_ID, checkoutSlug: 'donate' },
      }),
    )
  })

  it('pins gateway success/cancel URLs to the configured origin instead of the spoofable request Host', async () => {
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce(createLink())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction({ gatewayTransactionId: GATEWAY_TRANSACTION_ID }))

    // Bare Next.js: the inbound Host flows into req.url and there is no Origin/Referer.
    const response = await POST(
      new Request('https://evil.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'pin-key-1234567890',
        },
        body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 1 }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(201)
    expect(mockCreatePaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        successUrl: `https://merchant.example/pay/donate/success/${TRANSACTION_ID}`,
        cancelUrl: `https://merchant.example/pay/donate/cancel/${TRANSACTION_ID}`,
      }),
    )
  })

  it('pins the embedded session returnUrl/cancelUrl to the configured origin', async () => {
    mockEmFindOne.mockResolvedValue({
      id: GATEWAY_TRANSACTION_ID,
      providerKey: 'test_gateway',
      redirectUrl: null,
      gatewayMetadata: {
        clientSession: {
          type: 'embedded',
          rendererKey: 'inline',
          payload: {},
        },
      },
    })
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce(createLink())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction({ gatewayTransactionId: GATEWAY_TRANSACTION_ID }))

    const response = await POST(
      new Request('https://evil.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'embedded-key-1234567',
        },
        body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 1 }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(201)
    const payload = await response.json()
    expect(payload.paymentSession.payload.returnUrl).toBe(
      `https://merchant.example/pay/donate/success/${TRANSACTION_ID}`,
    )
    expect(payload.paymentSession.payload.cancelUrl).toBe(
      `https://merchant.example/pay/donate/cancel/${TRANSACTION_ID}`,
    )
  })

  it('rejects a spoofed X-Forwarded-Host that is not in the configured allowlist', async () => {
    const response = await POST(
      new Request('https://merchant.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'spoof-key-1234567890',
          'x-forwarded-host': 'evil.example',
        },
        body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 1 }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(403)
    const payload = await response.json()
    expect(payload.error).toBe('Invalid request host')
    expect(findOneWithDecryption as jest.Mock).not.toHaveBeenCalled()
  })

  it('accepts a correctly TLS-proxied request (internal http upstream, X-Forwarded-Proto https)', async () => {
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce(createLink())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(createTransaction({ gatewayTransactionId: GATEWAY_TRANSACTION_ID }))

    // Proxy terminated TLS: the upstream connection is plain http to an internal
    // host, while X-Forwarded-* carry the real public origin (matches APP_URL).
    const response = await POST(
      new Request('http://10.0.0.5:3000/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'proxied-key-12345678',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'merchant.example',
          host: '10.0.0.5:3000',
        },
        body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 1 }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(201)
    expect(mockCreatePaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        successUrl: `https://merchant.example/pay/donate/success/${TRANSACTION_ID}`,
        cancelUrl: `https://merchant.example/pay/donate/cancel/${TRANSACTION_ID}`,
      }),
    )
  })

  it('closes the self-pass bypass where a matching spoofed Origin and Host are supplied together', async () => {
    const response = await POST(
      new Request('https://merchant.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'self-pass-key-123456',
          origin: 'https://evil.example',
          host: 'evil.example',
        },
        body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 1 }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(403)
    const payload = await response.json()
    expect(payload.error).toBe('Invalid request host')
  })

  it('returns 201 when updateStatus rejects with concurrent_status_update (webhook won the race, payment succeeded)', async () => {
    // The webhook already advanced the transaction to 'completed' before the
    // submit route's updateStatus call — that 409 must be treated as benign
    // and the route must still return 201 with the real terminal transaction.
    const terminalTransaction = createTransaction({ status: 'completed', gatewayTransactionId: GATEWAY_TRANSACTION_ID })
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce(createLink())        // link lookup
      .mockResolvedValueOnce(null)               // no existing transaction (idempotency pre-check)
      .mockResolvedValueOnce(createTransaction()) // transaction after create
      .mockResolvedValueOnce(terminalTransaction) // refreshed transaction after conflict

    const conflictError = new CrudHttpError(409, {
      code: 'concurrent_status_update',
      currentStatus: 'completed',
      expectedStatus: 'processing',
      requestedStatus: 'processing',
      error: '[internal] concurrent update',
    })
    mockCommandExecute
      .mockResolvedValueOnce({ result: { id: TRANSACTION_ID } }) // create
      .mockRejectedValueOnce(conflictError)                      // updateStatus -> conflict

    const response = await POST(
      new Request('https://merchant.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'race-conflict-key-123',
          origin: 'https://merchant.example',
        },
        body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 1 }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(201)
    const payload = await response.json()
    expect(payload.transactionId).toBe(TRANSACTION_ID)
  })

  it('returns 201 when updateStatus rejects with invalid_status_transition (terminal state already set)', async () => {
    const terminalTransaction = createTransaction({ status: 'completed', gatewayTransactionId: GATEWAY_TRANSACTION_ID })
    ;(findOneWithDecryption as jest.Mock)
      .mockResolvedValueOnce(createLink())
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(createTransaction())
      .mockResolvedValueOnce(terminalTransaction)

    const invalidTransitionError = new CrudHttpError(409, {
      code: 'invalid_status_transition',
      currentStatus: 'completed',
      requestedStatus: 'processing',
      error: '[internal] invalid transition',
    })
    mockCommandExecute
      .mockResolvedValueOnce({ result: { id: TRANSACTION_ID } })
      .mockRejectedValueOnce(invalidTransitionError)

    const response = await POST(
      new Request('https://merchant.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'invalid-transition-key1',
          origin: 'https://merchant.example',
        },
        body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 1 }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(201)
    const payload = await response.json()
    expect(payload.transactionId).toBe(TRANSACTION_ID)
  })

  describe('payment amount precision', () => {
    function useCurrencyDecimalPlaces(decimalPlaces: number) {
      ;(createRequestContainer as jest.Mock).mockResolvedValue({
        resolve: (name: string) => {
          if (name === 'rateLimiterService') return { trustProxyDepth: 0 }
          if (name === 'em') return { findOne: mockEmFindOne }
          if (name === 'commandBus') return { execute: mockCommandExecute }
          if (name === 'paymentGatewayService') return { createPaymentSession: mockCreatePaymentSession }
          if (name === 'currencyPrecisionService') return { getDecimalPlaces: async () => decimalPlaces }
          throw new Error(`Unknown dependency: ${name}`)
        },
      })
    }

    function submitPrecisionRequest(idempotencyKey: string, body: Record<string, unknown>) {
      return POST(
        new Request('https://merchant.example/api/checkout/pay/donate/submit', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'Idempotency-Key': idempotencyKey,
            origin: 'https://merchant.example',
          },
          body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, ...body }),
        }),
        { params: { slug: 'donate' } },
      )
    }

    it('rejects a fixed price the provider cannot charge exactly before reserving the link or calling the provider', async () => {
      useCurrencyDecimalPlaces(4)
      ;(findOneWithDecryption as jest.Mock)
        .mockResolvedValueOnce({
          ...createLink(),
          pricingMode: 'fixed',
          fixedPriceAmount: '10.0051',
          fixedPriceCurrencyCode: 'USD',
        })
        .mockResolvedValueOnce(null)

      const response = await submitPrecisionRequest('precision-fixed-key-1', {})

      expect(response.status).toBe(400)
      const payload = await response.json()
      expect(typeof payload.error).toBe('string')
      expect(payload.error).toContain('10.0051')
      expect(mockCommandExecute).not.toHaveBeenCalled()
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
    })

    it('rejects a replayed transaction whose stored amount the provider cannot charge exactly', async () => {
      useCurrencyDecimalPlaces(4)
      ;(findOneWithDecryption as jest.Mock)
        .mockResolvedValueOnce(createLink())
        .mockResolvedValueOnce(createTransaction({ amount: '10.0051' }))

      const response = await submitPrecisionRequest('precision-replay-key-1', { amount: 10 })

      expect(response.status).toBe(400)
      expect(mockCommandExecute).not.toHaveBeenCalled()
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
    })

    it('rejects an over-precise custom amount before rounding or reserving the link', async () => {
      useCurrencyDecimalPlaces(2)
      ;(findOneWithDecryption as jest.Mock)
        .mockResolvedValueOnce(createLink())
        .mockResolvedValueOnce(null)

      const response = await submitPrecisionRequest('precision-rounded-key-1', { amount: 10.00001 })

      expect(response.status).toBe(400)
      const payload = await response.json()
      expect(typeof payload.error).toBe('string')
      expect(payload.error).toContain('10.00001')
      expect(mockCommandExecute).not.toHaveBeenCalled()
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
    })

    it('rejects 12.345 PLN instead of rounding to 12.35', async () => {
      useCurrencyDecimalPlaces(2)
      ;(findOneWithDecryption as jest.Mock)
        .mockResolvedValueOnce({ ...createLink(), customAmountCurrencyCode: 'PLN' })
        .mockResolvedValueOnce(null)

      const response = await submitPrecisionRequest('precision-pln-key-1', { amount: '12.345' })

      expect(response.status).toBe(400)
      const payload = await response.json()
      expect(payload.error).toContain('12.345')
      expect(payload.error).toContain('PLN')
      expect(mockCommandExecute).not.toHaveBeenCalled()
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
    })
  })

  describe('rate limiting is fail-closed', () => {
    function submitRequest() {
      return POST(
        new Request('https://merchant.example/api/checkout/pay/donate/submit', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'Idempotency-Key': 'rate-limit-key1',
            origin: 'https://merchant.example',
          },
          body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 1 }),
        }),
        { params: { slug: 'donate' } },
      )
    }

    it('asks the limiter to fail closed', async () => {
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(createLink())

      await submitRequest()

      expect(checkRateLimit).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ failClosed: true }),
      )
    })

    it('returns 503 without creating a payment session when the limiter cannot decide', async () => {
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(createLink())
      ;(checkRateLimit as jest.Mock).mockRejectedValue(new Error('backing store unreachable'))

      const response = await submitRequest()

      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({
        error: 'Service temporarily unavailable. Please try again later.',
      })
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('passes a 503 the limiter itself produced straight through', async () => {
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(createLink())
      ;(checkRateLimit as jest.Mock).mockResolvedValue(
        new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }),
      )

      const response = await submitRequest()

      expect(response.status).toBe(503)
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('rejects with 503 when no rate limiter is registered', async () => {
      ;(findOneWithDecryption as jest.Mock)
        .mockResolvedValueOnce(createLink())
        .mockResolvedValueOnce(createTransaction())
        .mockResolvedValueOnce(createTransaction())
        .mockResolvedValueOnce(createTransaction({ gatewayTransactionId: GATEWAY_TRANSACTION_ID }))
      ;(createRequestContainer as jest.Mock).mockResolvedValue({
        hasRegistration: (name: string) => name !== 'rateLimiterService',
        resolve: (name: string) => {
          if (name === 'rateLimiterService') throw new Error('rate limiter is not registered')
          if (name === 'em') return { findOne: mockEmFindOne }
          if (name === 'commandBus') return { execute: mockCommandExecute }
          if (name === 'paymentGatewayService') {
            return { createPaymentSession: mockCreatePaymentSession }
          }
          throw new Error(`Unknown dependency: ${name}`)
        },
      })

      const response = await POST(
        new Request('https://merchant.example/api/checkout/pay/donate/submit', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'Idempotency-Key': 'no-limiter-key-1234',
            origin: 'https://merchant.example',
          },
          body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 1 }),
        }),
        { params: { slug: 'donate' } },
      )

      expect(response.status).toBe(503)
      expect(checkRateLimit).not.toHaveBeenCalled()
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('returns localized Polish 429 copy when throttled', async () => {
      const polishDict = { ...polishCheckout }
      jest.mocked(resolveTranslations).mockResolvedValueOnce({
        locale: 'pl',
        dict: polishDict,
        t: createTranslator(polishDict),
        translate: createFallbackTranslator(polishDict),
      })
      ;(checkRateLimit as jest.Mock).mockImplementationOnce(
        async (_service: unknown, _config: unknown, _key: string, errorMessage: string) =>
          new Response(JSON.stringify({ error: errorMessage }), { status: 429 }),
      )

      const response = await submitRequest()

      expect(response.status).toBe(429)
      expect(await response.json()).toEqual({
        error: 'Zbyt wiele prób płatności. Spróbuj ponownie później.',
      })
      expect(mockCommandExecute).not.toHaveBeenCalled()
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
    })

    it('returns localized Polish 503 copy via RATE_LIMIT_UNAVAILABLE_KEY when the limiter fails closed', async () => {
      const polishUnavailable = 'Usługa jest chwilowo niedostępna. Spróbuj ponownie później.'
      const polishDict = {
        ...polishCheckout,
        'api.errors.rateLimitUnavailable': polishUnavailable,
      }
      jest.mocked(resolveTranslations).mockResolvedValue({
        locale: 'pl',
        dict: polishDict,
        t: createTranslator(polishDict),
        translate: createFallbackTranslator(polishDict),
      })

      ;(checkRateLimit as jest.Mock).mockRejectedValueOnce(new Error('backing store unreachable'))
      const thrownResponse = await submitRequest()
      expect(thrownResponse.status).toBe(503)
      expect(await thrownResponse.json()).toEqual({ error: polishUnavailable })

      ;(checkRateLimit as jest.Mock).mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }),
      )
      const degradedResponse = await submitRequest()
      expect(degradedResponse.status).toBe(503)
      expect(await degradedResponse.json()).toEqual({ error: polishUnavailable })

      expect(mockCommandExecute).not.toHaveBeenCalled()
      expect(mockCreatePaymentSession).not.toHaveBeenCalled()
    })
  })
})
