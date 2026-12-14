/** @jest-environment node */

/**
 * The opt-in payment operation key (checkout spec §7.2 "Payment operation key").
 * Only a caller that sends `operationKey` gets new behaviour; without it,
 * `sales.payments.create` behaves exactly as before.
 */

import { paymentCreateSchema, paymentUpdateSchema } from '../../data/validators'

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PAYMENT_ID = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'

describe('payment operation key — validators', () => {
  const base = { tenantId: TENANT_ID, organizationId: ORG_ID, orderId: ORDER_ID, amount: 10, currencyCode: 'USD' }

  it('accepts an optional, trimmed key on create', () => {
    expect(paymentCreateSchema.parse(base).operationKey).toBeUndefined()
    expect(paymentCreateSchema.parse({ ...base, operationKey: '  checkout:t1:payment  ' }).operationKey).toBe('checkout:t1:payment')
  })

  it('rejects a key that is empty after trim or longer than 191 characters', () => {
    expect(paymentCreateSchema.safeParse({ ...base, operationKey: '   ' }).success).toBe(false)
    expect(paymentCreateSchema.safeParse({ ...base, operationKey: '' }).success).toBe(false)
    expect(paymentCreateSchema.safeParse({ ...base, operationKey: 'k'.repeat(192) }).success).toBe(false)
    expect(paymentCreateSchema.safeParse({ ...base, operationKey: 'k'.repeat(191) }).success).toBe(true)
  })

  it('never carries a key into an update', () => {
    const parsed = paymentUpdateSchema.parse({ id: PAYMENT_ID, operationKey: 'checkout:t1:payment', paymentReference: 'INV-1' })
    expect(parsed).not.toHaveProperty('operationKey')
    expect(parsed.paymentReference).toBe('INV-1')
  })
})
