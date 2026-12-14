/** @jest-environment node */

import { SalesPayment, SalesPaymentOperationKey } from '../../data/entities'
import {
  PAYMENT_OPERATION_KEY_INDEX,
  PAYMENT_OPERATION_KEY_LEDGER_UNIQUE,
  findPaymentOperationKey,
  isPaymentOperationKeyViolation,
  relinkPaymentOperationKey,
  resolvePaymentOperationKeyReplay,
  retireOrderPaymentOperationKeys,
  retirePaymentOperationKeys,
} from '../paymentOperationKeys'

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PAYMENT_ID = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

function buildEm(found: unknown[] = [], options: { updated?: number[]; linked?: number } = {}) {
  const updated = [...(options.updated ?? [1])]
  return {
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue(found),
    count: jest.fn().mockResolvedValue(options.linked ?? 0),
    nativeUpdate: jest.fn(async () => (updated.length ? updated.shift() : 1)),
  }
}

function ledgerEntry(paymentId: string | null, amount = '10', currencyCode = 'USD') {
  return { paymentId, amount: { amount, currencyCode, currencyDecimalPlaces: 2 } }
}

describe('payment operation key helpers', () => {
  it('recognises a unique violation on either guard by shape and constraint name', () => {
    const driverError = (constraint: string) => Object.assign(new Error('duplicate key'), { code: '23505', constraint })
    expect(isPaymentOperationKeyViolation(driverError(PAYMENT_OPERATION_KEY_LEDGER_UNIQUE))).toBe(true)
    expect(isPaymentOperationKeyViolation(driverError(PAYMENT_OPERATION_KEY_INDEX))).toBe(true)
    expect(isPaymentOperationKeyViolation({ cause: { code: '23505', constraint: PAYMENT_OPERATION_KEY_INDEX } })).toBe(true)
    expect(isPaymentOperationKeyViolation(driverError('sales_orders_number_unique'))).toBe(false)
    expect(isPaymentOperationKeyViolation(Object.assign(new Error('fk'), { code: '23503', constraint: PAYMENT_OPERATION_KEY_INDEX }))).toBe(false)
    expect(isPaymentOperationKeyViolation(null)).toBe(false)
  })

  it('reads the ledger by tenant, organization, order and key', async () => {
    const em = buildEm()
    await findPaymentOperationKey(em as never, { ...scope, orderId: ORDER_ID, operationKey: 'checkout:t1:payment' })
    expect(em.findOne).toHaveBeenCalledWith(SalesPaymentOperationKey, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      orderId: ORDER_ID,
      operationKey: 'checkout:t1:payment',
    })
  })

  describe('replay answer', () => {
    it('is a duplicate for an equal amount and currency, by decimal equality and case-insensitively', () => {
      expect(resolvePaymentOperationKeyReplay(ledgerEntry(PAYMENT_ID, '10'), { amount: '10.00', currencyCode: 'usd' })).toBe('duplicate')
      expect(resolvePaymentOperationKeyReplay(ledgerEntry(PAYMENT_ID, '10.5000'), { amount: '10.5', currencyCode: 'USD' })).toBe('duplicate')
    })

    it('conflicts on a different amount or currency', () => {
      expect(resolvePaymentOperationKeyReplay(ledgerEntry(PAYMENT_ID, '10'), { amount: '10.01', currencyCode: 'USD' })).toBe('conflict')
      expect(resolvePaymentOperationKeyReplay(ledgerEntry(PAYMENT_ID, '10'), { amount: '10', currencyCode: 'EUR' })).toBe('conflict')
    })

    it('stays retired once the payment was removed, whatever the request', () => {
      expect(resolvePaymentOperationKeyReplay(ledgerEntry(null, '10'), { amount: '10', currencyCode: 'USD' })).toBe('retired')
      expect(resolvePaymentOperationKeyReplay(ledgerEntry(null, '10'), { amount: '99', currencyCode: 'EUR' })).toBe('retired')
    })
  })

  it('retires keys by payment id within the scope and never deletes a ledger row', async () => {
    const em = buildEm()
    await retirePaymentOperationKeys(em as never, { ...scope, paymentIds: [PAYMENT_ID, PAYMENT_ID, ''] })
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    const [entity, where, values] = em.nativeUpdate.mock.calls[0]
    expect(entity).toBe(SalesPaymentOperationKey)
    expect(where).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID, paymentId: { $in: [PAYMENT_ID] } })
    expect(values).toMatchObject({ paymentId: null })
    expect(values.updatedAt).toBeInstanceOf(Date)

    const idle = buildEm()
    await retirePaymentOperationKeys(idle as never, { ...scope, paymentIds: [] })
    expect(idle.nativeUpdate).not.toHaveBeenCalled()
  })

  it('retires the keys of an order\'s keyed payments before they are hard-deleted', async () => {
    const em = buildEm([{ id: PAYMENT_ID }])
    await retireOrderPaymentOperationKeys(em as never, { ...scope, orderId: ORDER_ID })
    expect(em.find).toHaveBeenCalledWith(
      SalesPayment,
      { order: ORDER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, operationKey: { $ne: null } },
      { fields: ['id'], disableIdentityMap: true },
    )
    expect(em.nativeUpdate.mock.calls[0][1]).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID, paymentId: { $in: [PAYMENT_ID] } })

    const unkeyed = buildEm([])
    await retireOrderPaymentOperationKeys(unkeyed as never, { ...scope, orderId: ORDER_ID })
    expect(unkeyed.nativeUpdate).not.toHaveBeenCalled()
  })

  it('re-links only a retired row of the same order and key', async () => {
    const em = buildEm()
    await relinkPaymentOperationKey(em as never, { ...scope, orderId: ORDER_ID, operationKey: 'checkout:t1:payment', paymentId: PAYMENT_ID })
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(em.count).not.toHaveBeenCalled()
    const [entity, where, values] = em.nativeUpdate.mock.calls[0]
    expect(entity).toBe(SalesPaymentOperationKey)
    expect(where).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      orderId: ORDER_ID,
      operationKey: 'checkout:t1:payment',
      paymentId: null,
    })
    expect(values).toMatchObject({ paymentId: PAYMENT_ID })
  })

  describe('re-link of a payment that sales.payments.update moved to another order', () => {
    const link = { ...scope, orderId: ORDER_ID, operationKey: 'checkout:t1:payment', paymentId: PAYMENT_ID }

    it('re-links the one retired row with the key, which belongs to the creating order', async () => {
      const em = buildEm([{ id: 'ledger-row' }], { updated: [0, 1] })
      await relinkPaymentOperationKey(em as never, link)
      expect(em.count).toHaveBeenCalledWith(SalesPaymentOperationKey, { ...scope, paymentId: PAYMENT_ID })
      expect(em.find).toHaveBeenCalledWith(
        SalesPaymentOperationKey,
        { ...scope, operationKey: 'checkout:t1:payment', paymentId: null },
        { fields: ['id'], limit: 2, disableIdentityMap: true },
      )
      expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
      expect(em.nativeUpdate.mock.calls[1][1]).toEqual({ ...scope, id: 'ledger-row', paymentId: null })
      expect(em.nativeUpdate.mock.calls[1][2]).toMatchObject({ paymentId: PAYMENT_ID })
    })

    it('does nothing when a row already points at the payment', async () => {
      const em = buildEm([{ id: 'ledger-row' }], { updated: [0], linked: 1 })
      await relinkPaymentOperationKey(em as never, link)
      expect(em.find).not.toHaveBeenCalled()
      expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    })

    it('does nothing when the retired rows with the key are ambiguous', async () => {
      const em = buildEm([{ id: 'ledger-a' }, { id: 'ledger-b' }], { updated: [0] })
      await relinkPaymentOperationKey(em as never, link)
      expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    })
  })
})
