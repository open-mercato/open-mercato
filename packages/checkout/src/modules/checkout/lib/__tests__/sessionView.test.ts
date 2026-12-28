import type { CheckoutSession } from '../../data/entities'
import { toCheckoutSessionView } from '../sessionView'

const VIEW_KEYS = [
  'id', 'status', 'step', 'channel', 'cartId', 'storeId', 'linkId', 'currencyCode', 'locale',
  'customerId', 'customerUserId', 'email', 'phone', 'shippingAddress', 'billingAddress',
  'billingSameAsShipping', 'shippingMethod', 'quotedTotals', 'paymentMethodCode', 'purchaseOrderNumber',
  'requiredSteps', 'completedSteps', 'availableTransitions', 'invalidation', 'submitAttempt',
  'submitProgress', 'outcomeKind', 'salesOrderId', 'salesQuoteId', 'failureCode', 'termsAcceptedAt',
  'consentFlags', 'expiresAt', 'completedAt', 'createdAt', 'updatedAt',
].sort()

const FORBIDDEN_KEYS = [
  'tokenHash', 'token_hash', 'creditReservationKey', 'stockReservationKey', 'submitIdempotencyKey',
  'paymentIntentRef', 'failureDetail', 'pendingEvents', 'linkSlotAttempt', 'tenantId', 'organizationId',
  'invalidationReason',
]

const SECRET_VALUES = [
  'hash-secret', 'credit-key-secret', 'stock-key-secret', 'idem-key-secret', 'pi_secret', 'detail-secret',
]

const address = { addressLine1: 'Main 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' }

function buildSession(): CheckoutSession {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    tenantId: '22222222-2222-4222-8222-222222222222',
    organizationId: '33333333-3333-4333-8333-333333333333',
    tokenHash: 'hash-secret',
    cartId: '44444444-4444-4444-8444-444444444444',
    storeId: null,
    linkId: null,
    channel: 'storefront',
    status: 'open',
    step: 'addresses',
    currencyCode: 'EUR',
    locale: 'en',
    email: 'buyer@example.com',
    phone: '+48123456789',
    customerId: null,
    customerUserId: null,
    shippingAddress: address,
    billingAddress: null,
    billingSameAsShipping: true,
    shippingMethod: null,
    quotedTotals: null,
    invalidationReason: null,
    deliveryWindowId: null,
    paymentMethodCode: null,
    paymentIntentRef: 'pi_secret',
    paymentExpiresAt: null,
    purchaseOrderNumber: null,
    creditReservationKey: 'credit-key-secret',
    stockReservationKey: 'stock-key-secret',
    submitIdempotencyKey: 'idem-key-secret',
    submitAttempt: 0,
    submitProgress: null,
    linkSlotAttempt: 3,
    submitStartedAt: null,
    outcomeKind: null,
    salesOrderId: null,
    salesQuoteId: null,
    termsAcceptedAt: new Date('2026-12-18T10:00:00.000Z'),
    consentFlags: { marketing: true },
    failureCode: null,
    failureDetail: 'detail-secret',
    expiresAt: new Date('2026-12-18T11:00:00.000Z'),
    completedAt: null,
    pendingEvents: [{ eventId: 'checkout.session.completed', payload: {} }],
    createdAt: new Date('2026-12-18T09:00:00.000Z'),
    updatedAt: new Date('2026-12-18T09:30:00.000Z'),
    deletedAt: null,
  } as CheckoutSession
}

describe('toCheckoutSessionView', () => {
  it('returns exactly the §9.3 key set', () => {
    expect(Object.keys(toCheckoutSessionView(buildSession(), { includePii: true })).sort()).toEqual(VIEW_KEYS)
    expect(Object.keys(toCheckoutSessionView(buildSession(), { includePii: false })).sort()).toEqual(VIEW_KEYS)
  })

  it('never carries a forbidden column or its value', () => {
    for (const includePii of [true, false]) {
      const view = toCheckoutSessionView(buildSession(), { includePii })
      for (const key of FORBIDDEN_KEYS) expect(view).not.toHaveProperty(key)
      const serialized = JSON.stringify(view)
      for (const secret of SECRET_VALUES) expect(serialized).not.toContain(secret)
    }
  })

  it('returns PII for the buyer and nulls it otherwise', () => {
    const withPii = toCheckoutSessionView(buildSession(), { includePii: true })
    expect(withPii.email).toBe('buyer@example.com')
    expect(withPii.phone).toBe('+48123456789')
    expect(withPii.shippingAddress).toEqual(address)

    const withoutPii = toCheckoutSessionView(buildSession(), { includePii: false })
    expect(withoutPii.email).toBeNull()
    expect(withoutPii.phone).toBeNull()
    expect(withoutPii.shippingAddress).toBeNull()
    expect(withoutPii.billingAddress).toBeNull()
  })

  it('serializes timestamps as ISO strings and derives the step fields', () => {
    const view = toCheckoutSessionView(buildSession(), { includePii: false })
    expect(view.createdAt).toBe('2026-12-18T09:00:00.000Z')
    expect(view.updatedAt).toBe('2026-12-18T09:30:00.000Z')
    expect(view.expiresAt).toBe('2026-12-18T11:00:00.000Z')
    expect(view.termsAcceptedAt).toBe('2026-12-18T10:00:00.000Z')
    expect(view.completedAt).toBeNull()
    expect(view.invalidation).toBeNull()
    expect(view.requiredSteps).toEqual(['contact', 'addresses', 'delivery', 'payment', 'review'])
    expect(view.completedSteps).toEqual(['contact', 'addresses'])
    expect(view.availableTransitions).toEqual(['contact', 'delivery'])
  })

  it('serializes the stored shipping method and quoted totals as money objects, without the internal tax rate', () => {
    const eur = (amount: string) => ({ amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 })
    const session = {
      ...buildSession(),
      shippingMethod: {
        deliveryMethodCode: 'flat_rate', providerKey: null, serviceCode: null, label: 'Standard delivery',
        cost: eur('10.00'), estimatedDays: null, quotedAt: '2026-12-22T10:00:00.000Z', source: 'flat_rate', taxRate: '23',
      },
      quotedTotals: {
        goodsGross: eur('100.00'), deliveryCost: eur('12.30'), deliveryDiscount: eur('12.30'), payableGross: eur('100.00'),
        currencyCode: 'EUR', appliedPromotionIds: ['promo-1'], cartUpdatedAt: '2026-12-22T09:00:00.000Z', evaluatedAt: '2026-12-22T10:00:00.000Z',
      },
    } as CheckoutSession

    const view = toCheckoutSessionView(session, { includePii: false })

    expect(view.shippingMethod).toEqual({
      deliveryMethodCode: 'flat_rate', providerKey: null, serviceCode: null, label: 'Standard delivery',
      cost: '10', costMoney: { amount: '10', currencyCode: 'EUR' }, currencyCode: 'EUR', estimatedDays: null,
      quotedAt: '2026-12-22T10:00:00.000Z', source: 'flat_rate',
    })
    expect(view.quotedTotals).toEqual({
      goodsGross: '100',
      goodsGrossMoney: { amount: '100', currencyCode: 'EUR' },
      deliveryCost: '12.3',
      deliveryCostMoney: { amount: '12.3', currencyCode: 'EUR' },
      deliveryDiscount: '12.3',
      deliveryDiscountMoney: { amount: '12.3', currencyCode: 'EUR' },
      payableGross: '100',
      payableGrossMoney: { amount: '100', currencyCode: 'EUR' },
      currencyCode: 'EUR', appliedPromotionIds: ['promo-1'], cartUpdatedAt: '2026-12-22T09:00:00.000Z', evaluatedAt: '2026-12-22T10:00:00.000Z',
    })
  })

  it('preserves legacy decimal-string snapshots without inventing currency precision', () => {
    const shippingMethod = {
      deliveryMethodCode: 'flat_rate', providerKey: null, serviceCode: null, label: 'Standard delivery',
      cost: '10.00', currencyCode: 'EUR', estimatedDays: null, quotedAt: '2026-12-22T10:00:00.000Z', source: 'flat_rate',
    }
    const quotedTotals = {
      goodsGross: '100.00', deliveryCost: '12.30', deliveryDiscount: '0.00', payableGross: '112.30',
      currencyCode: 'EUR', appliedPromotionIds: [], cartUpdatedAt: '2026-12-22T09:00:00.000Z', evaluatedAt: '2026-12-22T10:00:00.000Z',
    }
    const view = toCheckoutSessionView({ ...buildSession(), shippingMethod, quotedTotals } as CheckoutSession, { includePii: false })

    expect(view.shippingMethod).toEqual(shippingMethod)
    expect(view.quotedTotals).toEqual(quotedTotals)
  })

  it('reads a stored value of another shape as null', () => {
    const session = {
      ...buildSession(),
      shippingMethod: { deliveryMethodCode: 'flat_rate', cost: '10.00' },
      quotedTotals: { deliveryCost: '10.00' },
    } as CheckoutSession

    const view = toCheckoutSessionView(session, { includePii: true })

    expect(view.shippingMethod).toBeNull()
    expect(view.quotedTotals).toBeNull()
  })

  it('reads invalidation from the stored reason and ignores an unknown one', () => {
    expect(toCheckoutSessionView({ ...buildSession(), invalidationReason: 'address_changed' } as CheckoutSession, { includePii: false }).invalidation)
      .toEqual({ reason: 'address_changed' })
    expect(toCheckoutSessionView({ ...buildSession(), invalidationReason: 'cart_changed' } as CheckoutSession, { includePii: false }).invalidation)
      .toEqual({ reason: 'cart_changed' })
    expect(toCheckoutSessionView({ ...buildSession(), invalidationReason: 'other' } as unknown as CheckoutSession, { includePii: false }).invalidation)
      .toBeNull()
  })
})
