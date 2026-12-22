import { asFunction, asValue, createContainer, InjectionMode, type AwilixContainer } from 'awilix'
import type { SalesAdjustmentDraft, SalesLineSnapshot } from '@open-mercato/core/modules/sales/lib/types'
import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import { createMoney, type Currency } from '@open-mercato/shared/lib/money'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { loadPricingInput, priceDelivery, toPricedOption, toStoredShippingMethod, type CheckoutPricingInput } from '../deliveryPricing'
import type { QuotedDeliveryOption } from '../deliveryRateQuote'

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
const NOW = new Date('2026-12-22T10:00:00.000Z')

function flatRate(taxRate: string | null, cost = '10.00'): QuotedDeliveryOption {
  return {
    deliveryMethodCode: 'flat_rate',
    providerKey: null,
    serviceCode: null,
    label: 'checkout.delivery.flatRateLabel',
    labelKey: 'checkout.delivery.flatRateLabel',
    cost: createMoney(cost, EUR),
    estimatedDays: null,
    source: 'flat_rate',
    taxRate,
  }
}

function productLine(): SalesLineSnapshot {
  return {
    kind: 'product',
    productId: 'product-1',
    productVariantId: null,
    name: 'Widget',
    quantity: 1,
    currencyCode: 'EUR',
    unitPriceNet: 100,
    unitPriceGross: 123,
    taxRate: 23,
  } as unknown as SalesLineSnapshot
}

function pricingInput(overrides: Partial<CheckoutPricingInput> = {}): CheckoutPricingInput {
  return {
    lines: [{ cartLineId: 'line-1', snapshot: productLine() }],
    adjustments: [],
    totals: { grandTotalGrossAmount: 123, grandTotalGrossAmountExact: '123.00' },
    currencyCode: 'EUR',
    updatedAt: new Date('2026-12-22T09:00:00.000Z'),
    promotion: {
      items: [{ lineId: 'line-1', productId: 'product-1', variantId: null, quantity: '1', unitPriceNet: '100', unitPriceGross: '123', priceIsPromotional: false }],
      buyer: { customerId: null, customerIds: [], customerGroupIds: [] },
      codes: [{ id: 'code-freeship', type: 'static' }],
    },
    ...overrides,
  }
}

function deliveryEffect(deliveryMethodCode: string, amountGross: string) {
  return { type: 'DELIVERY_DISCOUNT', deliveryMethodCode, amountGross, amountNet: amountGross, basis: 'gross', appliesTo: 'order', currency: 'EUR', label: {} }
}

function containerWith(registrations: { sales?: unknown; evaluate?: jest.Mock | null } = {}): AwilixContainer {
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  container.register({ salesCalculationService: asValue(registrations.sales ?? new DefaultSalesCalculationService()) })
  if (registrations.evaluate) {
    const evaluate = registrations.evaluate
    container.register({ promotionsService: asFunction(() => ({ evaluate })).scoped() })
  }
  return container
}

function stubSales(grandTotalGrossAmountExact = '999.99') {
  const calls: Array<{ lines: SalesLineSnapshot[]; adjustments: SalesAdjustmentDraft[] }> = []
  const service = {
    calculateLine: jest.fn(),
    calculateDocumentTotals: jest.fn(async (opts: { lines: SalesLineSnapshot[]; adjustments?: SalesAdjustmentDraft[] }) => {
      calls.push({ lines: opts.lines, adjustments: opts.adjustments ?? [] })
      const isShippingOnly = opts.lines.length === 0
      return {
        kind: 'order',
        currencyCode: 'EUR',
        lines: [],
        adjustments: opts.adjustments ?? [],
        metadata: {},
        totals: isShippingOnly
          ? { shippingGrossAmount: 12.3, shippingGrossAmountExact: '12.30', grandTotalGrossAmount: 12.3, grandTotalGrossAmountExact: '12.30' }
          : { grandTotalGrossAmount: Number(grandTotalGrossAmountExact), grandTotalGrossAmountExact },
      }
    }),
  }
  return { service, calls }
}

beforeEach(() => {
  mockReportError.mockReset()
})

describe('priceDelivery (§5.3, §5.4, §4.1)', () => {
  it('derives the gross shipping charge through sales from the net rate and the store tax rate', async () => {
    const price = await priceDelivery(containerWith(), { pricingInput: null, option: flatRate('23'), currency: EUR, scope, now: NOW })

    expect(price.costGross.amount.toFixed(2)).toBe('12.30')
    expect(price.deliveryDiscount.amount.toFixed()).toBe('0')
    expect(price.quotedTotals).toBeNull()
  })

  it('leaves an untaxed shipping charge at its net amount when no tax rate is configured', async () => {
    const price = await priceDelivery(containerWith(), { pricingInput: null, option: flatRate(null), currency: EUR, scope, now: NOW })

    expect(price.costGross.amount.toFixed(2)).toBe('10.00')
  })

  it('sends the shipping and discount adjustments to sales with metadata.taxRate and takes the payable from sales verbatim', async () => {
    const { service, calls } = stubSales('987.65')
    const evaluate = jest.fn(async () => ({ appliedPromotions: [{ promotionId: 'promo-free', effects: [deliveryEffect('flat_rate', '-12.30')] }] }))

    const price = await priceDelivery(containerWith({ sales: service, evaluate }), {
      pricingInput: pricingInput(), option: flatRate('23'), currency: EUR, scope, now: NOW,
    })

    expect(calls).toHaveLength(2)
    expect(calls[0].lines).toEqual([])
    expect(calls[0].adjustments).toEqual([
      expect.objectContaining({ scope: 'order', kind: 'shipping', amountNetExact: '10', metadata: { taxRate: '23' } }),
    ])
    expect(calls[1].lines).toEqual([productLine()])
    expect(calls[1].adjustments).toEqual([
      expect.objectContaining({ kind: 'shipping', amountNetExact: '10', metadata: { taxRate: '23' } }),
      expect.objectContaining({ scope: 'order', kind: 'discount', amountGrossExact: '12.3', metadata: { taxRate: '23' }, promotionId: 'promo-free' }),
    ])
    expect(calls[1].adjustments[1]).not.toHaveProperty('amountNetExact')
    expect(price.quotedTotals).toEqual({
      goodsGross: { amount: '123', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
      deliveryCost: { amount: '12.3', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
      deliveryDiscount: { amount: '12.3', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
      payableGross: { amount: '987.65', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
      currencyCode: 'EUR',
      appliedPromotionIds: ['promo-free'],
      cartUpdatedAt: '2026-12-22T09:00:00.000Z',
      evaluatedAt: '2026-12-22T10:00:00.000Z',
    })
  })

  it('keeps the cart order adjustments ahead of the shipping charge', async () => {
    const { service, calls } = stubSales()
    const cartDiscount: SalesAdjustmentDraft = { scope: 'order', kind: 'discount', amountNetExact: '5', amountGrossExact: '6.15', position: 3 }

    await priceDelivery(containerWith({ sales: service }), {
      pricingInput: pricingInput({ adjustments: [cartDiscount] }), option: flatRate('23'), currency: EUR, scope, now: NOW,
    })

    expect(calls[1].adjustments[0]).toBe(cartDiscount)
    expect(calls[1].adjustments[1]).toMatchObject({ kind: 'shipping', position: 4 })
    expect(calls[1].adjustments).toHaveLength(2)
  })

  it('computes the payable with the real sales engine: goods + gross shipping − discount', async () => {
    const evaluate = jest.fn(async () => ({ appliedPromotions: [{ promotionId: 'promo-half', effects: [deliveryEffect('flat_rate', '-6.15')] }] }))

    const price = await priceDelivery(containerWith({ evaluate }), {
      pricingInput: pricingInput(), option: flatRate('23'), currency: EUR, scope, now: NOW,
    })

    expect(price.costGross.amount.toFixed(2)).toBe('12.30')
    expect(price.deliveryDiscount.amount.toFixed(2)).toBe('6.15')
    expect(price.quotedTotals?.payableGross.amount).toBe('129.15')
  })

  it('passes the entered codes from the pricing input, so a code-gated free shipping applies at selection', async () => {
    const evaluate = jest.fn(async (input: { codes: Array<{ id: string }> }) => ({
      appliedPromotions: input.codes.some((code) => code.id === 'code-freeship')
        ? [{ promotionId: 'promo-coded', effects: [deliveryEffect('flat_rate', '-12.30')] }]
        : [],
    }))

    const price = await priceDelivery(containerWith({ evaluate }), {
      pricingInput: pricingInput(), option: flatRate('23'), currency: EUR, scope, now: NOW,
    })

    expect(price.deliveryDiscount.amount.toFixed(2)).toBe('12.30')
    expect(price.appliedPromotionIds).toEqual(['promo-coded'])
  })

  it('ignores a delivery discount of another method code', async () => {
    const evaluate = jest.fn(async () => ({ appliedPromotions: [{ promotionId: 'promo-x', effects: [deliveryEffect('inpost:locker', '-12.30')] }] }))

    const price = await priceDelivery(containerWith({ evaluate }), { pricingInput: pricingInput(), option: flatRate('23'), currency: EUR, scope, now: NOW })

    expect(price.deliveryDiscount.amount.toFixed()).toBe('0')
    expect(price.quotedTotals?.appliedPromotionIds).toEqual([])
    expect(price.quotedTotals?.payableGross.amount).toBe('135.3')
  })

  it('applies no discount without promotionsService, or when its evaluation throws (reported)', async () => {
    const absent = await priceDelivery(containerWith(), { pricingInput: pricingInput(), option: flatRate('23'), currency: EUR, scope, now: NOW })
    expect(absent.deliveryDiscount.amount.toFixed()).toBe('0')
    expect(mockReportError).not.toHaveBeenCalled()

    const evaluate = jest.fn(async () => {
      throw new Error('promotions down')
    })
    const failed = await priceDelivery(containerWith({ evaluate }), { pricingInput: pricingInput(), option: flatRate('23'), currency: EUR, scope, now: NOW })
    expect(failed.deliveryDiscount.amount.toFixed()).toBe('0')
    expect(failed.quotedTotals?.payableGross.amount).toBe('135.3')
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })

  it('answers 503 checkout_sessions_unavailable without salesCalculationService', async () => {
    const container = createContainer({ injectionMode: InjectionMode.PROXY })

    await expect(priceDelivery(container, { pricingInput: null, option: flatRate('23'), currency: EUR, scope, now: NOW }))
      .rejects.toMatchObject({ status: 503, body: expect.objectContaining({ code: 'checkout_sessions_unavailable' }) })
  })
})

describe('loadPricingInput', () => {
  it('reads through cartService.getCheckoutPricingInput with the session scope', async () => {
    const getCheckoutPricingInput = jest.fn(async () => pricingInput())
    const container = { resolve: (name: string) => (name === 'cartService' ? { getCheckoutPricingInput } : undefined) }

    await expect(loadPricingInput(container, { tenantId: 'tenant-1', organizationId: 'org-1' }, 'cart-1')).resolves.toMatchObject({ currencyCode: 'EUR' })
    expect(getCheckoutPricingInput).toHaveBeenCalledWith({ cartId: 'cart-1', tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('answers null without cartService, or with one that predates the read', async () => {
    await expect(loadPricingInput({ resolve: () => undefined }, { tenantId: 't', organizationId: 'o' }, 'cart-1')).resolves.toBeNull()
    await expect(loadPricingInput({ resolve: () => ({ getCheckoutView: jest.fn() }) }, { tenantId: 't', organizationId: 'o' }, 'cart-1')).resolves.toBeNull()
  })
})

describe('stored shipping method', () => {
  it('re-prices a legacy decimal-string method using the resolved currency', () => {
    const stored = {
      deliveryMethodCode: 'flat_rate', providerKey: null, serviceCode: null, label: 'Standard delivery',
      cost: '10.00', currencyCode: 'EUR', estimatedDays: null, quotedAt: NOW.toISOString(), source: 'flat_rate' as const, taxRate: null,
    }

    const option = toPricedOption(stored, EUR)

    expect(option.cost.amount.toFixed(2)).toBe('10.00')
    expect(option.cost.currency).toBe(EUR)
  })

  it('stores the net cost as a MoneySnapshot with the shown label and the internal tax rate, and restores it for re-pricing', () => {
    const stored = toStoredShippingMethod(flatRate('23'), 'Standard delivery', NOW)

    expect(stored).toEqual({
      deliveryMethodCode: 'flat_rate', providerKey: null, serviceCode: null, label: 'Standard delivery',
      cost: { amount: '10', currencyCode: 'EUR', currencyDecimalPlaces: 2 }, estimatedDays: null,
      quotedAt: '2026-12-22T10:00:00.000Z', source: 'flat_rate', taxRate: '23',
    })
    const option = toPricedOption(stored, EUR)
    expect(option.deliveryMethodCode).toBe('flat_rate')
    expect(option.cost.amount.toFixed(2)).toBe('10.00')
    expect(option.taxRate).toBe('23')
  })
})
