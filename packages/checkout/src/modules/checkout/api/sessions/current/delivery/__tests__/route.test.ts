/** @jest-environment node */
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

const mockResolveSessionDeliveryOptions = jest.fn()
jest.mock('../../../../../lib/sessionDeliveryOptions', () => ({
  resolveSessionDeliveryOptions: (...args: unknown[]) => mockResolveSessionDeliveryOptions(...args),
}))

const mockRunRouteMutationGuards = jest.fn()
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { restoreMoney } from '@open-mercato/shared/lib/money'
import type { QuotedDeliveryOption } from '../../../../../lib/deliveryRateQuote'
import { POST, metadata } from '../route'

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const CART_ID = '44444444-4444-4444-8444-444444444444'
const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const TOKEN = 'session-token-1'
const SESSION_UPDATED_AT = new Date('2026-12-22T09:30:00.000Z')

const allowed = { allowed: true, remainingPoints: 10, msBeforeNext: 0, consumedPoints: 1 }

const flatRate: QuotedDeliveryOption = {
  deliveryMethodCode: 'flat_rate',
  providerKey: null,
  serviceCode: null,
  label: 'checkout.delivery.flatRateLabel',
  labelKey: 'checkout.delivery.flatRateLabel',
  cost: restoreMoney({ amount: '10.00', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
  estimatedDays: null,
  source: 'flat_rate',
  taxRate: '23',
}

const locker: QuotedDeliveryOption = {
  deliveryMethodCode: 'inpost:locker',
  providerKey: 'inpost',
  serviceCode: 'locker',
  label: 'Paczkomat',
  labelKey: null,
  cost: restoreMoney({ amount: '12.99', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
  estimatedDays: 2,
  source: 'carrier',
  taxRate: '23',
}

let execute: jest.Mock
let cartService: Record<string, unknown> | undefined
let evaluate: jest.Mock | undefined

function unresolved(name: string): Error {
  const error = new Error(`Could not resolve '${name}'.`)
  error.name = 'AwilixResolutionError'
  return error
}

function makeContainer() {
  const registrations = (): Record<string, unknown> => ({
    rateLimiterService: { trustProxyDepth: 0, consume: jest.fn(async () => allowed) },
    salesCalculationService: new DefaultSalesCalculationService(),
    commandBus: { execute },
    cartService,
  })
  return {
    hasRegistration: () => true,
    resolve: (name: string) => {
      const value = registrations()[name]
      if (value === undefined) throw unresolved(name)
      return value
    },
    createScope: () => ({
      register: () => undefined,
      resolve: (name: string) => {
        if (name === 'promotionsService' && evaluate) return { evaluate }
        throw unresolved(name)
      },
    }),
  }
}

function pricingInput(codes: Array<{ id: string; type: 'static' | 'dynamic' }>) {
  return {
    lines: [{
      cartLineId: 'line-1',
      snapshot: { kind: 'product', productId: 'product-1', productVariantId: null, name: 'Widget', quantity: 1, currencyCode: 'EUR', unitPriceNet: 100, unitPriceGross: 123, taxRate: 23 },
    }],
    adjustments: [],
    totals: { grandTotalGrossAmount: 123, grandTotalGrossAmountExact: '123.00' },
    currencyCode: 'EUR',
    updatedAt: new Date('2026-12-22T09:00:00.000Z'),
    promotion: {
      items: [{ lineId: 'line-1', productId: 'product-1', variantId: null, quantity: '1', unitPriceNet: '100', unitPriceGross: '123', priceIsPromotional: false }],
      buyer: { customerId: null, customerIds: [], customerGroupIds: [] },
      codes,
    },
  }
}

function request(body: unknown, headers: Record<string, string> = { 'X-Checkout-Session-Token': TOKEN }) {
  return new Request('https://shop.example.com/api/checkout/sessions/current/delivery', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

function sentInput(): Record<string, unknown> {
  return (execute.mock.calls[0][1] as { input: Record<string, unknown> }).input
}

beforeEach(() => {
  jest.clearAllMocks()
  cartService = undefined
  evaluate = undefined
  execute = jest.fn(async () => ({ result: { session: { id: SESSION_ID, status: 'open', step: 'delivery', updatedAt: SESSION_UPDATED_AT } } }))
  mockCreateRequestContainer.mockImplementation(async () => makeContainer())
  mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: jest.fn(async () => undefined) })
  mockResolveCurrentSession.mockResolvedValue({
    session: { id: SESSION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, cartId: CART_ID, currencyCode: 'EUR', updatedAt: SESSION_UPDATED_AT },
    scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    view: { updatedAt: '2026-12-22T09:00:00.000Z', customerUserId: null },
    storeContext: null,
  })
  mockResolveSessionDeliveryOptions.mockResolvedValue([locker, flatRate])
})

describe('POST /api/checkout/sessions/current/delivery', () => {
  it('is an anonymous route', () => {
    expect(metadata).toEqual({ path: '/checkout/sessions/current/delivery', POST: { requireAuth: false } })
  })

  it('stores the offered option with the translated label, its net cost and the session version it was priced against', async () => {
    const response = await POST(request({ deliveryMethodCode: 'flat_rate' }))

    expect(response.status).toBe(200)
    expect(execute).toHaveBeenCalledWith('checkout.session.update', expect.anything())
    const input = sentInput()
    expect(input).toMatchObject({ sessionId: SESSION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, patch: {} })
    expect(input.delivery).toEqual({
      shippingMethod: {
        deliveryMethodCode: 'flat_rate',
        providerKey: null,
        serviceCode: null,
        label: 't(checkout.delivery.flatRateLabel)',
        cost: { amount: '10', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
        estimatedDays: null,
        quotedAt: expect.any(String),
        source: 'flat_rate',
        taxRate: '23',
      },
      quotedTotals: null,
      pricedAgainstUpdatedAt: SESSION_UPDATED_AT.toISOString(),
    })
  })

  it('answers 422 delivery_unavailable for a code not just offered and runs no command', async () => {
    const response = await POST(request({ deliveryMethodCode: 'dhl:express' }))

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: 'delivery_unavailable', message: 't(checkout.sessions.errors.delivery_unavailable)' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects a client-sent price or window with 400', async () => {
    for (const body of [{ deliveryMethodCode: 'flat_rate', cost: '0' }, { deliveryMethodCode: 'flat_rate', deliveryWindowId: CART_ID }]) {
      const response = await POST(request(body))
      expect(response.status).toBe(400)
    }
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps the uniform 404 of resolveCurrentSession', async () => {
    mockResolveCurrentSession.mockRejectedValueOnce(new CrudHttpError(404, { error: '[internal] not found', code: 'not_found' }))

    const response = await POST(request({ deliveryMethodCode: 'flat_rate' }))

    expect(response.status).toBe(404)
    expect(mockResolveSessionDeliveryOptions).not.toHaveBeenCalled()
  })

  it('passes the command 409s through: a stale computation and a session that is not open', async () => {
    const conflict = { error: 'Record changed', code: 'optimistic_lock_conflict', currentUpdatedAt: '2026-12-22T09:31:00.000Z', expectedUpdatedAt: '2026-12-22T09:30:00.000Z' }
    execute.mockRejectedValueOnce(new CrudHttpError(409, conflict))
    const stale = await POST(request({ deliveryMethodCode: 'flat_rate' }))
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual(conflict)

    execute.mockRejectedValueOnce(new CrudHttpError(409, { error: '[internal] not open', code: 'session_not_open' }))
    const notOpen = await POST(request({ deliveryMethodCode: 'flat_rate' }))
    expect(notOpen.status).toBe(409)
    expect((await notOpen.json()).error).toBe('session_not_open')
  })

  it('applies a code-gated free-shipping promotion at selection: the entered code reaches promotions and the payable drops (Must keep)', async () => {
    cartService = { getCheckoutPricingInput: jest.fn(async () => pricingInput([{ id: 'code-freeship', type: 'static' }])) }
    evaluate = jest.fn(async (input: { deliveryMethodCode: string; codes: Array<{ id: string }> }) => ({
      appliedPromotions: input.codes.some((code) => code.id === 'code-freeship')
        ? [{ promotionId: 'promo-coded', effects: [{ type: 'DELIVERY_DISCOUNT', deliveryMethodCode: input.deliveryMethodCode, amountGross: '-12.30', amountNet: '-12.30', basis: 'gross' }] }]
        : [],
    }))

    const response = await POST(request({ deliveryMethodCode: 'flat_rate' }))

    expect(response.status).toBe(200)
    const delivery = sentInput().delivery as { quotedTotals: Record<string, unknown> }
    expect(delivery.quotedTotals).toEqual({
      goodsGross: { amount: '123', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
      deliveryCost: { amount: '12.3', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
      deliveryDiscount: { amount: '12.3', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
      payableGross: { amount: '123', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
      currencyCode: 'EUR',
      appliedPromotionIds: ['promo-coded'],
      cartUpdatedAt: '2026-12-22T09:00:00.000Z',
      evaluatedAt: expect.any(String),
    })
  })
})
