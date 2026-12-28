/** @jest-environment node */
// Cart spec §14 `TC-CART-TRUST-02`, HTTP half (slice CA2b, D-R5-19): no public body can set
// `unit_price_override`. Both line-adding routes parse a `.strict()` body and answer `400`
// before any line command is dispatched.
import { POST as addLine } from '../lines/route'
import { POST as bulkAdd } from '../lines/bulk/route'
import { cartLineAddRequestSchema, cartLineBulkAddRequestSchema } from '../../../data/validators'

const mockExecute = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({ execute: mockExecute, fork: () => ({}) }) }),
}))
jest.mock('../../../lib/rateLimit', () => ({ enforceCartRateLimit: async () => null }))
jest.mock('../../../lib/currentCartRoute', () => {
  const actual = jest.requireActual('../../../lib/currentCartRoute')
  return {
    ...actual,
    resolveRouteContextOrError: async () => ({
      ok: true,
      routeContext: { tenantId: 'tenant-1', organizationId: 'org-1', storeId: 'store-1', channel: 'storefront' },
    }),
    buildCommandContext: () => ({}),
    resolveCurrentCart: async () => ({
      cart: { id: 'cart-1', updatedAt: new Date('2026-12-16T00:00:00.000Z') },
      priceChanges: [],
      versionBumpReason: null,
    }),
  }
})

const PRODUCT_ID = '33333333-3333-4333-8333-333333333333'
const override = { amount: { amount: '1.00', currency: { code: 'USD', decimalPlaces: 2 } }, basis: 'net' }

function postJson(url: string, body: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cart-Token': 'test-token' },
    body: JSON.stringify(body),
  })
}

describe('TC-CART-TRUST-02 — public line bodies refuse unitPriceOverride', () => {
  beforeEach(() => mockExecute.mockClear())

  it('POST /api/cart/current/lines answers 400 and dispatches no line command', async () => {
    const response = await addLine(postJson('http://localhost/api/cart/current/lines', {
      productId: PRODUCT_ID,
      quantity: 1,
      unitPriceOverride: override,
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: '[internal] invalid request body' })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('POST /api/cart/current/lines/bulk answers 400 and dispatches no line command', async () => {
    const response = await bulkAdd(postJson('http://localhost/api/cart/current/lines/bulk', {
      lines: [{ productId: PRODUCT_ID, quantity: 1, unitPriceOverride: override }],
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: '[internal] invalid request body' })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('the request schemas reject the field at the top level and on a bulk entry', () => {
    expect(cartLineAddRequestSchema.safeParse({ productId: PRODUCT_ID, quantity: 1, unitPriceOverride: override }).success).toBe(false)
    expect(cartLineBulkAddRequestSchema.safeParse({ lines: [{ productId: PRODUCT_ID, quantity: 1, unitPriceOverride: override }] }).success).toBe(false)
    expect(cartLineBulkAddRequestSchema.safeParse({ lines: [], unitPriceOverride: override }).success).toBe(false)
  })
})
