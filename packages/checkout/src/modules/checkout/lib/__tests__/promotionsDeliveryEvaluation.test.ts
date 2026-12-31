import { asFunction, asValue, createContainer, InjectionMode, type AwilixContainer } from 'awilix'
import { createMoney, type Currency } from '@open-mercato/shared/lib/money'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { evaluateCheckoutPromotions, evaluateDeliveryDiscount, type DeliveryDiscountInput } from '../promotionsDeliveryEvaluation'

const mockReportError = jest.fn()
const stopReportingErrors = registerTelemetryRuntime({
  canUseGlobalTracePropagation: () => false,
  captureTraceContext: () => ({}),
  continueTrace: (_carrier, _name, work) => work(),
  recordHttpDuration: () => undefined,
  reportError: mockReportError,
  shutdown: async () => undefined,
})
afterAll(stopReportingErrors)

const EUR = { code: 'EUR', decimalPlaces: 2, symbol: null } as unknown as Currency
const scope = { tenantId: 'tenant-1', organizationId: 'org-1', sessionId: 'session-1' }

type EvaluateResult = { appliedPromotions: Array<{ promotionId: string; promotionName?: string; effects: Array<Record<string, unknown>> }> }

function input(overrides: Partial<DeliveryDiscountInput> = {}): DeliveryDiscountInput {
  return {
    scope,
    promotion: {
      items: [{ lineId: 'line-1', productId: 'product-1', variantId: null, quantity: '1', unitPriceNet: '10', unitPriceGross: '12.3', priceIsPromotional: false }],
      buyer: { customerId: 'customer-1', customerIds: ['customer-1'], customerGroupIds: ['group-1'] },
      codes: [{ id: 'code-freeship', type: 'static' }],
    },
    deliveryMethodCode: 'flat_rate',
    deliveryCostGross: createMoney('12.30', EUR),
    evaluatedAt: '2026-12-22T10:00:00.000Z',
    ...overrides,
  }
}

function deliveryEffect(deliveryMethodCode: string, amountGross: string) {
  return { type: 'DELIVERY_DISCOUNT', deliveryMethodCode, amountGross, amountNet: amountGross, basis: 'gross', appliesTo: 'order', currency: 'EUR', label: {} }
}

function containerWith(evaluate: jest.Mock | null): { container: AwilixContainer; seenAuth: unknown[] } {
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  const seenAuth: unknown[] = []
  if (evaluate) {
    container.register({
      promotionsService: asFunction((cradle: { auth?: unknown }) => {
        seenAuth.push(cradle.auth)
        return { evaluate }
      }).scoped(),
    })
  }
  return { container, seenAuth }
}

beforeEach(() => {
  mockReportError.mockReset()
})

describe('evaluateDeliveryDiscount (§5.4)', () => {
  it('registers auth on a child scope of a real Awilix container, never on the parent', async () => {
    const evaluate = jest.fn(async (): Promise<EvaluateResult> => ({ appliedPromotions: [] }))
    const { container, seenAuth } = containerWith(evaluate)

    await evaluateDeliveryDiscount(container, input())

    expect(seenAuth).toEqual([{ tenantId: 'tenant-1', orgId: 'org-1' }])
    expect(container.hasRegistration('auth')).toBe(false)
  })

  it('passes the entered codes, the buyer, the items and the gross delivery cost as Money', async () => {
    const evaluate = jest.fn(async (): Promise<EvaluateResult> => ({ appliedPromotions: [] }))
    const { container } = containerWith(evaluate)

    await evaluateDeliveryDiscount(container, input())

    const [sent] = evaluate.mock.calls[0] as unknown as [Record<string, unknown>]
    expect(sent).toMatchObject({
      currency: 'EUR',
      codes: [{ id: 'code-freeship', type: 'static' }],
      buyer: { customerId: 'customer-1', customerIds: ['customer-1'], customerGroupIds: ['group-1'] },
      deliveryMethodCode: 'flat_rate',
      evaluatedAt: '2026-12-22T10:00:00.000Z',
      customerOrderCount: null,
      cartWeight: null,
    })
    expect((sent.items as unknown[]).length).toBe(1)
    expect((sent.deliveryCost as { amount: { toFixed(): string } }).amount.toFixed()).toBe('12.3')
  })

  it('returns the discount magnitude and the promotion of the selected method only', async () => {
    const evaluate = jest.fn(async (): Promise<EvaluateResult> => ({
      appliedPromotions: [
        { promotionId: 'promo-other', effects: [deliveryEffect('inpost:locker', '-12.30')] },
        { promotionId: 'promo-flat', effects: [deliveryEffect('flat_rate', '-5.00'), { type: 'CART_DISCOUNT', amountGross: '-3.00' }] },
      ],
    }))
    const { container } = containerWith(evaluate)

    const result = await evaluateDeliveryDiscount(container, input())

    expect(result?.promotionIds).toEqual(['promo-flat'])
    expect(result?.amountGross.amount.toFixed()).toBe('5')
  })

  it('never returns more than the gross delivery cost', async () => {
    const evaluate = jest.fn(async (): Promise<EvaluateResult> => ({
      appliedPromotions: [
        { promotionId: 'promo-a', effects: [deliveryEffect('flat_rate', '-10.00')] },
        { promotionId: 'promo-b', effects: [deliveryEffect('flat_rate', '-10.00')] },
      ],
    }))
    const { container } = containerWith(evaluate)

    const result = await evaluateDeliveryDiscount(container, input())

    expect(result?.promotionIds).toEqual(['promo-a', 'promo-b'])
    expect(result?.amountGross.amount.toFixed()).toBe('12.3')
  })

  it('answers null when only another method has a delivery discount', async () => {
    const evaluate = jest.fn(async (): Promise<EvaluateResult> => ({
      appliedPromotions: [{ promotionId: 'promo-other', effects: [deliveryEffect('inpost:locker', '-12.30')] }],
    }))
    const { container } = containerWith(evaluate)

    await expect(evaluateDeliveryDiscount(container, input())).resolves.toBeNull()
  })

  it('answers null without promotionsService', async () => {
    const { container } = containerWith(null)

    await expect(evaluateDeliveryDiscount(container, input())).resolves.toBeNull()
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('reports a thrown evaluation and answers null instead of failing the selection', async () => {
    const evaluate = jest.fn(async () => {
      throw new Error('promotions down')
    })
    const { container } = containerWith(evaluate)

    await expect(evaluateDeliveryDiscount(container, input())).resolves.toBeNull()
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'promotions down' }),
      expect.objectContaining({ code: 'checkout.delivery_promotion_evaluation_failed' }),
    )
  })

  it('reads the auth of the child scope even when the parent already has one', async () => {
    const evaluate = jest.fn(async (): Promise<EvaluateResult> => ({ appliedPromotions: [] }))
    const { container, seenAuth } = containerWith(evaluate)
    container.register({ auth: asValue({ tenantId: 'staff-tenant', orgId: 'staff-org' }) })

    await evaluateDeliveryDiscount(container, input())

    expect(seenAuth).toEqual([{ tenantId: 'tenant-1', orgId: 'org-1' }])
    expect(container.resolve('auth')).toEqual({ tenantId: 'staff-tenant', orgId: 'staff-org' })
  })
})

describe('evaluateCheckoutPromotions (§7.2 step 2, D-CH4-3)', () => {
  it('returns every applied promotion with its effects and the delivery discount', async () => {
    const cartEffect = { type: 'CART_DISCOUNT', amountGross: '1.23', amountNet: '1.00', currency: 'EUR' }
    const evaluate = jest.fn(async (): Promise<EvaluateResult> => ({
      appliedPromotions: [
        { promotionId: 'promo-cart', promotionName: 'Cart', effects: [cartEffect] },
        { promotionId: 'promo-ship', promotionName: 'Ship', effects: [deliveryEffect('flat_rate', '2.00')] },
      ],
    }))
    const { container } = containerWith(evaluate)

    const result = await evaluateCheckoutPromotions(container, input())

    expect(result.status).toBe('evaluated')
    expect(result.appliedPromotions).toEqual([
      { promotionId: 'promo-cart', promotionName: 'Cart', effects: [cartEffect] },
      { promotionId: 'promo-ship', promotionName: 'Ship', effects: [deliveryEffect('flat_rate', '2.00')] },
    ])
    expect(result.deliveryDiscount?.promotionIds).toEqual(['promo-ship'])
  })

  it('is unavailable without promotionsService and failed when the evaluation throws', async () => {
    await expect(evaluateCheckoutPromotions(containerWith(null).container, input())).resolves.toEqual({
      deliveryDiscount: null,
      appliedPromotions: [],
      status: 'unavailable',
    })
    const evaluate = jest.fn(async () => {
      throw new Error('promotions down')
    })
    await expect(evaluateCheckoutPromotions(containerWith(evaluate).container, input())).resolves.toEqual({
      deliveryDiscount: null,
      appliedPromotions: [],
      status: 'failed',
    })
  })
})
