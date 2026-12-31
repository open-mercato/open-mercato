/** @jest-environment node */
import { createMemoryStrategy, type CacheStrategy } from '@open-mercato/cache'

const mockCreateRequestContainer = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string) => `t(${key})`,
    t: (key: string) => `t(${key})`,
  })),
}))

const mockResolveCurrentSession = jest.fn()
jest.mock('../../../../../lib/currentSessionRoute', () => ({
  ...jest.requireActual('../../../../../lib/currentSessionRoute'),
  resolveCurrentSession: (...args: unknown[]) => mockResolveCurrentSession(...args),
}))

const mockComputeDeliveryOptions = jest.fn()
jest.mock('../../../../../lib/deliveryRateQuote', () => ({
  ...jest.requireActual('../../../../../lib/deliveryRateQuote'),
  computeDeliveryOptions: (...args: unknown[]) => mockComputeDeliveryOptions(...args),
}))

import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { restoreMoney } from '@open-mercato/shared/lib/money'
import { deliveryUnavailableError, type QuotedDeliveryOption } from '../../../../../lib/deliveryRateQuote'
import { hashCheckoutSessionToken } from '../../../../../lib/sessionToken'
import { checkoutDeliveryOptionsResponseDocSchema } from '../../../openapi'
import { GET, metadata } from '../route'

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const CART_ID = '44444444-4444-4444-8444-444444444444'
const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const STORE_ID = '66666666-6666-4666-8666-666666666666'
const TOKEN = 'session-token-1'

const allowed = { allowed: true, remainingPoints: 10, msBeforeNext: 0, consumedPoints: 1 }
const rejected = { allowed: false, remainingPoints: 0, msBeforeNext: 5_000, consumedPoints: 99 }

const NOT_FOUND = { error: 'not_found', message: 't(checkout.sessions.errors.not_found)' }

const shippingAddress = { addressLine1: 'ul. Marszałkowska 10', city: 'Warszawa', postalCode: '00-001', country: 'PL' }
const storeContext = { store: { id: STORE_ID, settings: {} }, channel: null, tenantId: TENANT_ID, organizationId: ORG_ID }

const carrierOption: QuotedDeliveryOption = {
  deliveryMethodCode: 'inpost:locker',
  providerKey: 'inpost',
  serviceCode: 'locker',
  label: 'Paczkomat',
  labelKey: null,
  cost: restoreMoney({ amount: '12.99', currencyCode: 'PLN', currencyDecimalPlaces: 2 }),
  estimatedDays: 2,
  source: 'carrier',
  taxRate: '23',
}

const flatRateOption: QuotedDeliveryOption = {
  deliveryMethodCode: 'flat_rate',
  providerKey: null,
  serviceCode: null,
  label: 'checkout.delivery.flatRateLabel',
  labelKey: 'checkout.delivery.flatRateLabel',
  cost: restoreMoney({ amount: '14.90', currencyCode: 'PLN', currencyDecimalPlaces: 2 }),
  estimatedDays: null,
  source: 'flat_rate',
  taxRate: '23',
}

let consume: jest.Mock
let limiterRegistered: boolean
let cache: CacheStrategy
let cartService: Record<string, unknown> | undefined
let evaluate: jest.Mock | undefined
let childAuth: unknown[]

function unresolved(name: string): Error {
  const error = new Error(`Could not resolve '${name}'.`)
  error.name = 'AwilixResolutionError'
  return error
}

function makeContainer() {
  const registrations = (): Record<string, unknown> => ({
    rateLimiterService: { trustProxyDepth: 0, consume },
    cache,
    salesCalculationService: new DefaultSalesCalculationService(),
    cartService,
  })
  return {
    hasRegistration: (name: string) => name !== 'rateLimiterService' || limiterRegistered,
    resolve: (name: string) => {
      if (name === 'rateLimiterService' && !limiterRegistered) throw new Error('not registered')
      const value = registrations()[name]
      if (value === undefined) throw unresolved(name)
      return value
    },
    createScope: () => {
      const local: Record<string, unknown> = {}
      return {
        register: (values: Record<string, { resolve: () => unknown }>) => {
          for (const [key, resolver] of Object.entries(values)) local[key] = resolver.resolve()
        },
        resolve: (name: string) => {
          if (name === 'promotionsService' && evaluate) {
            childAuth.push(local.auth)
            return { evaluate }
          }
          throw unresolved(name)
        },
      }
    },
  }
}

function pricingInput() {
  return {
    lines: [{
      cartLineId: 'line-1',
      snapshot: { kind: 'product', productId: 'product-1', productVariantId: null, name: 'Widget', quantity: 1, currencyCode: 'PLN', unitPriceNet: 100, unitPriceGross: 123, taxRate: 23 },
    }],
    adjustments: [],
    totals: { grandTotalGrossAmount: 123, grandTotalGrossAmountExact: '123.00' },
    currencyCode: 'PLN',
    updatedAt: new Date('2026-12-19T09:00:00.000Z'),
    promotion: {
      items: [{ lineId: 'line-1', productId: 'product-1', variantId: null, quantity: '1', unitPriceNet: '100', unitPriceGross: '123', priceIsPromotional: false }],
      buyer: { customerId: null, customerIds: [], customerGroupIds: [] },
      codes: [{ id: 'code-freeship', type: 'static' }],
    },
  }
}

function resolvedSession(overrides: Record<string, unknown> = {}) {
  return {
    session: {
      id: SESSION_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: CART_ID,
      storeId: STORE_ID,
      currencyCode: 'PLN',
      shippingAddress,
      ...overrides,
    },
    scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    view: { updatedAt: '2026-12-19T10:00:00.000Z' },
    storeContext,
  }
}

function request(headers: Record<string, string> = { 'X-Checkout-Session-Token': TOKEN }) {
  return new Request('https://shop.example.com/api/checkout/sessions/current/delivery-options', { method: 'GET', headers })
}

async function read(response: Response) {
  return { status: response.status, body: await response.json() }
}

beforeEach(() => {
  jest.clearAllMocks()
  consume = jest.fn(async () => allowed)
  limiterRegistered = true
  cache = createMemoryStrategy()
  cartService = undefined
  evaluate = undefined
  childAuth = []
  mockCreateRequestContainer.mockImplementation(async () => makeContainer())
  mockResolveCurrentSession.mockResolvedValue(resolvedSession())
  mockComputeDeliveryOptions.mockResolvedValue([carrierOption])
})

describe('GET /api/checkout/sessions/current/delivery-options', () => {
  it('is an anonymous route', () => {
    expect(metadata).toEqual({ path: '/checkout/sessions/current/delivery-options', GET: { requireAuth: false } })
  })

  it('answers the uniform 404 without a token header', async () => {
    expect(await read(await GET(request({})))).toEqual({ status: 404, body: NOT_FOUND })
    expect(consume).not.toHaveBeenCalled()
    expect(mockResolveCurrentSession).not.toHaveBeenCalled()
  })

  it('consumes the per-session bucket keyed by the token hash before resolving the session', async () => {
    const order: string[] = []
    consume.mockImplementation(async () => { order.push('limit'); return allowed })
    mockResolveCurrentSession.mockImplementation(async () => { order.push('resolve'); return resolvedSession() })

    await GET(request())

    expect(order).toEqual(['limit', 'resolve'])
    const key = consume.mock.calls[0][0] as string
    expect(key).toContain(hashCheckoutSessionToken(TOKEN))
    expect(key).not.toContain(TOKEN)
    expect(consume.mock.calls[0][1]).toMatchObject({ points: 30, duration: 60 })
  })

  it('answers 429 without resolving the session when the bucket is empty', async () => {
    consume.mockResolvedValue(rejected)

    const response = await GET(request())

    expect(response.status).toBe(429)
    expect(mockResolveCurrentSession).not.toHaveBeenCalled()
  })

  it('fails closed with 503 when no rate limiter is registered', async () => {
    limiterRegistered = false

    const response = await GET(request())

    expect(response.status).toBe(503)
    expect(mockResolveCurrentSession).not.toHaveBeenCalled()
    expect(mockComputeDeliveryOptions).not.toHaveBeenCalled()
  })

  it('keeps the 404 and 503 answers of resolveCurrentSession', async () => {
    mockResolveCurrentSession.mockRejectedValueOnce(new CrudHttpError(404, { error: '[internal] checkout session not found', code: 'not_found' }))
    expect(await read(await GET(request()))).toEqual({ status: 404, body: NOT_FOUND })

    mockResolveCurrentSession.mockRejectedValueOnce(
      new CrudHttpError(503, { error: '[internal] cart unavailable', code: 'checkout_sessions_unavailable' }),
    )
    expect(await read(await GET(request()))).toEqual({
      status: 503,
      body: { error: 'checkout_sessions_unavailable', message: 't(checkout.sessions.errors.checkout_sessions_unavailable)' },
    })
    expect(mockComputeDeliveryOptions).not.toHaveBeenCalled()
  })

  it('answers 422 delivery_unavailable with the §9.2 body', async () => {
    mockComputeDeliveryOptions.mockRejectedValue(deliveryUnavailableError())

    expect(await read(await GET(request()))).toEqual({
      status: 422,
      body: { error: 'delivery_unavailable', message: 't(checkout.sessions.errors.delivery_unavailable)' },
    })
  })

  it('returns exactly the §9.3 keys, with the flat-rate label translated', async () => {
    mockComputeDeliveryOptions.mockResolvedValue([flatRateOption])

    const { status, body } = await read(await GET(request()))

    expect(status).toBe(200)
    expect(Object.keys(body).sort()).toEqual(['evaluatedAt', 'options'])
    expect(typeof body.evaluatedAt).toBe('string')
    expect(body.options).toEqual([
      {
        deliveryMethodCode: 'flat_rate',
        providerKey: null,
        serviceCode: null,
        label: 't(checkout.delivery.flatRateLabel)',
        cost: { amount: '14.9', currencyCode: 'PLN' },
        costGross: { amount: '18.33', currencyCode: 'PLN' },
        deliveryDiscount: { amount: '0', currencyCode: 'PLN' },
        currencyCode: 'PLN',
        estimatedDays: null,
        source: 'flat_rate',
      },
    ])
    for (const hidden of ['taxRate', 'labelKey']) {
      expect(body.options[0]).not.toHaveProperty(hidden)
    }
    expect(checkoutDeliveryOptionsResponseDocSchema.strict().safeParse(body).success).toBe(true)
  })

  it('passes the session, its own scope and the resolved store context to the quote', async () => {
    await GET(request())

    expect(mockComputeDeliveryOptions).toHaveBeenCalledWith(expect.anything(), {
      session: {
        id: SESSION_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        storeId: STORE_ID,
        currencyCode: 'PLN',
        shippingAddress,
      },
      storeContext,
    })
  })

  it('passes the link of a link session and shows its flat-rate label with costGross from the link tax rate', async () => {
    const linkId = '77777777-7777-4777-8777-777777777777'
    mockResolveCurrentSession.mockResolvedValue(resolvedSession({ storeId: null, linkId }))
    mockComputeDeliveryOptions.mockResolvedValue([
      { ...flatRateOption, label: 'Kurier DPD', cost: restoreMoney({ amount: '20.00', currencyCode: 'PLN', currencyDecimalPlaces: 2 }), taxRate: '8' },
    ])

    const { status, body } = await read(await GET(request()))

    expect(status).toBe(200)
    expect(mockComputeDeliveryOptions).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ session: expect.objectContaining({ storeId: null, linkId }) }),
    )
    expect(body.options).toEqual([
      expect.objectContaining({
        label: 'Kurier DPD',
        cost: { amount: '20', currencyCode: 'PLN' },
        costGross: { amount: '21.6', currencyCode: 'PLN' },
      }),
    ])
  })

  it('serves a repeated request from the cache without computing again', async () => {
    const first = await read(await GET(request()))
    const second = await read(await GET(request()))

    expect(mockComputeDeliveryOptions).toHaveBeenCalledTimes(1)
    expect(second.body.options).toEqual(first.body.options)
    expect(second.body.options[0]).toMatchObject({ deliveryMethodCode: 'inpost:locker', label: 'Paczkomat', cost: { amount: '12.99', currencyCode: 'PLN' } })
  })

  it('recomputes when the cart version or the address changes', async () => {
    await GET(request())
    mockResolveCurrentSession.mockResolvedValue({ ...resolvedSession(), view: { updatedAt: '2026-12-19T10:05:00.000Z' } })
    await GET(request())
    mockResolveCurrentSession.mockResolvedValue({
      ...resolvedSession({ shippingAddress: { ...shippingAddress, postalCode: '00-002' } }),
      view: { updatedAt: '2026-12-19T10:05:00.000Z' },
    })
    await GET(request())

    expect(mockComputeDeliveryOptions).toHaveBeenCalledTimes(3)
  })

  it('never writes the raw token into a cache key', async () => {
    const setSpy = jest.spyOn(cache, 'set')

    await GET(request())

    expect(setSpy).toHaveBeenCalledTimes(1)
    const key = setSpy.mock.calls[0][0] as string
    expect(key).toContain(SESSION_ID)
    expect(key).not.toContain(TOKEN)
  })

  it('prices every option: costGross from sales and the delivery discount of that method only', async () => {
    mockComputeDeliveryOptions.mockResolvedValue([carrierOption, flatRateOption])
    const getCheckoutPricingInput = jest.fn(async () => pricingInput())
    cartService = { getCheckoutPricingInput }
    evaluate = jest.fn(async (input: { deliveryMethodCode: string; codes: Array<{ id: string }> }) => ({
      appliedPromotions: input.deliveryMethodCode === 'flat_rate' && input.codes.some((code) => code.id === 'code-freeship')
        ? [{ promotionId: 'promo-free', effects: [{ type: 'DELIVERY_DISCOUNT', deliveryMethodCode: 'flat_rate', amountGross: '-18.33', amountNet: '-18.33', basis: 'gross' }] }]
        : [],
    }))

    const { status, body } = await read(await GET(request()))

    expect(status).toBe(200)
    expect(getCheckoutPricingInput).toHaveBeenCalledWith({ cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(body.options[0]).toMatchObject({
      deliveryMethodCode: 'inpost:locker',
      costGross: { amount: '15.98', currencyCode: 'PLN' },
      deliveryDiscount: { amount: '0', currencyCode: 'PLN' },
    })
    expect(body.options[1]).toMatchObject({
      deliveryMethodCode: 'flat_rate',
      costGross: { amount: '18.33', currencyCode: 'PLN' },
      deliveryDiscount: { amount: '18.33', currencyCode: 'PLN' },
    })
    expect(childAuth).toEqual([{ tenantId: TENANT_ID, orgId: ORG_ID }, { tenantId: TENANT_ID, orgId: ORG_ID }])
    expect(checkoutDeliveryOptionsResponseDocSchema.strict().safeParse(body).success).toBe(true)
  })

  it('shows no delivery discount when cartService does not offer the pricing read', async () => {
    cartService = { getCheckoutView: jest.fn() }
    evaluate = jest.fn()

    const { status, body } = await read(await GET(request()))

    expect(status).toBe(200)
    expect(body.options[0].deliveryDiscount).toEqual({ amount: '0', currencyCode: 'PLN' })
    expect(evaluate).not.toHaveBeenCalled()
  })
})
