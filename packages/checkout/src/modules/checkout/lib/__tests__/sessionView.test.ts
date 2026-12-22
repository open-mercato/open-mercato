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
})
