/** @jest-environment node */

/**
 * The opt-in payment operation key (checkout spec §7.2 "Payment operation key").
 * Only a caller that sends `operationKey` gets new behaviour; without it,
 * `sales.payments.create` behaves exactly as before.
 */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveNotificationService } from '../../../notifications/lib/notificationService'
import { SalesOrder, SalesPayment, SalesPaymentOperationKey } from '../../data/entities'
import { paymentCreateSchema, paymentUpdateSchema } from '../../data/validators'
import { PAYMENT_OPERATION_KEY_INDEX, PAYMENT_OPERATION_KEY_LEDGER_UNIQUE } from '../../lib/paymentOperationKeys'
import { loadPaymentSnapshot, restorePaymentSnapshot, type PaymentSnapshot } from '../payments'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ locale: 'en', dict: {}, t: (key: string) => key, translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn().mockResolvedValue(null),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({ loadCustomFieldValues: jest.fn().mockResolvedValue({}) }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({ emitCrudSideEffects: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({ invalidateCrudCache: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn().mockResolvedValue(undefined),
  setRecordCustomFieldsBatch: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('../../../notifications/lib/notificationService', () => {
  const createForFeature = jest.fn().mockResolvedValue(undefined)
  return { resolveNotificationService: jest.fn().mockReturnValue({ createForFeature }) }
})
jest.mock('../../notifications', () => ({
  notificationTypes: [
    {
      type: 'sales.payment.received',
      module: 'sales',
      titleKey: 'sales.notifications.payment.received.title',
      bodyKey: 'sales.notifications.payment.received.body',
      severity: 'info',
    },
  ],
}))
jest.mock('../../lib/dictionaries', () => ({
  resolveDictionaryEntryValue: jest.fn(async (_em: unknown, id: string | null) =>
    id === '66666666-6666-4666-8666-666666666666' ? 'confirmed' : null,
  ),
}))
const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PAYMENT_ID = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'
const CONFIRMED_ENTRY_ID = '66666666-6666-4666-8666-666666666666'
const KEY = 'checkout:11111111-1111-4111-8111-111111111111:payment'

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

  it('reads an explicit null key as no key', () => {
    expect(paymentCreateSchema.parse({ ...base, operationKey: null }).operationKey).toBeNull()
  })

  it('never carries a key into an update', () => {
    const parsed = paymentUpdateSchema.parse({ id: PAYMENT_ID, operationKey: 'checkout:t1:payment', paymentReference: 'INV-1' })
    expect(parsed).not.toHaveProperty('operationKey')
    expect(parsed.paymentReference).toBe('INV-1')
  })
})

type Ledger = { paymentId: string | null; amount: { amount: string; currencyCode: string; currencyDecimalPlaces: number } }

function makeOrder() {
  return {
    id: ORDER_ID,
    orderNumber: 'ORDER-7',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    status: 'draft',
    currencyCode: 'USD',
    paymentMethodId: null,
    paymentMethodCode: null,
    grandTotalGrossAmount: '100',
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    deletedAt: null,
  }
}

function buildEm(ledger: { inTransaction?: Ledger | null; afterRollback?: Ledger | null } = {}) {
  let created = 0
  const tx = {
    findOne: jest.fn(async (entity: unknown) => (entity === SalesPaymentOperationKey ? ledger.inTransaction ?? null : null)),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
      if (entity === SalesPayment) created += 1
      return { ...data, id: data.id ?? (entity === SalesPayment ? `${PAYMENT_ID.slice(0, -1)}${created}` : 'ledger-row') }
    }),
    persist: jest.fn(),
    remove: jest.fn(),
    nativeUpdate: jest.fn().mockResolvedValue(1),
    flush: jest.fn().mockResolvedValue(undefined),
    getReference: jest.fn((_entity: unknown, id: unknown) => ({ id })),
  }
  const em = {
    findOne: jest.fn(async (entity: unknown) => (entity === SalesPaymentOperationKey ? ledger.afterRollback ?? null : null)),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => callback(tx)),
  }
  return { em, tx }
}

function buildCtx(em: unknown, options: { currencies?: Record<string, number> } = {}) {
  const currencies = options.currencies ?? { USD: 2, EUR: 2 }
  const currencyPrecisionService = {
    getDecimalPlaces: jest.fn(async ({ code }: { code: string }) => currencies[code] ?? null),
    getCurrency: jest.fn(async ({ code }: { code: string }) =>
      code in currencies ? { code, decimalPlaces: currencies[code], symbol: null } : null,
    ),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return { fork: jest.fn().mockReturnValue(em) }
      if (name === 'currencyPrecisionService') return currencyPrecisionService
      if (name === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
      return {}
    }),
  }
  const ctx = {
    container,
    auth: { sub: '11111111-1111-4111-8111-111111111111', tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    request: {} as Request,
    organizationScope: null,
  }
  return { ctx: ctx as never, currencyPrecisionService }
}

const handler = () => commandRegistry.get('sales.payments.create')!

async function create(ctx: unknown, input: Record<string, unknown>) {
  return handler().execute!(
    { orderId: ORDER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, amount: '10', currencyCode: 'USD', ...input },
    ctx as never,
  ) as Promise<{ paymentId: string; duplicate?: boolean; orderTotals?: unknown }>
}

const createForFeatureMock = () => (resolveNotificationService as jest.Mock)().createForFeature as jest.Mock

function createdEntities(tx: ReturnType<typeof buildEm>['tx'], entity: unknown) {
  return tx.create.mock.calls.filter(([target]) => target === entity).map(([, data]) => data as Record<string, unknown>)
}

function ledgerReads(target: { findOne: jest.Mock }) {
  return target.findOne.mock.calls.filter(([entity]) => entity === SalesPaymentOperationKey)
}

function expectNoEffects() {
  expect(emitCrudSideEffects).not.toHaveBeenCalled()
  expect(createForFeatureMock()).not.toHaveBeenCalled()
  expect(emitSalesEventMock).not.toHaveBeenCalled()
}

describe('sales.payments.create with an operation key', () => {
  beforeAll(async () => {
    await import('../payments')
  })

  beforeEach(() => {
    jest.clearAllMocks()
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) =>
      entity === SalesOrder ? makeOrder() : entity === SalesPaymentOperationKey ? _em.findOne(entity, where, options) : null,
    )
  })

  it('without a key behaves as before: no ledger read or write, and a repeated reference makes two payments', async () => {
    const { em, tx } = buildEm()
    const { ctx, currencyPrecisionService } = buildCtx(em)
    const first = await create(ctx, { paymentReference: 'INV-1' })
    const second = await create(ctx, { paymentReference: 'INV-1' })
    expect(first.paymentId).not.toBe(second.paymentId)
    expect(first.duplicate).toBeUndefined()
    expect(createdEntities(tx, SalesPayment)).toHaveLength(2)
    expect(createdEntities(tx, SalesPayment).every((payment) => payment.operationKey === null)).toBe(true)
    expect(createdEntities(tx, SalesPaymentOperationKey)).toHaveLength(0)
    expect(ledgerReads(tx)).toHaveLength(0)
    expect(currencyPrecisionService.getCurrency).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).toHaveBeenCalledTimes(2)
    expect(createForFeatureMock()).toHaveBeenCalledTimes(2)
  })

  it('writes the ledger row with the payment id and the amount as Money columns', async () => {
    const { em, tx } = buildEm()
    const { ctx } = buildCtx(em)
    const result = await create(ctx, { operationKey: KEY, amount: '10.50', paymentReference: 'gw-1' })
    expect(result.duplicate).toBeUndefined()
    const [payment] = createdEntities(tx, SalesPayment)
    expect(payment).toMatchObject({ operationKey: KEY, paymentReference: 'gw-1', amount: '10.5' })
    const [ledger] = createdEntities(tx, SalesPaymentOperationKey)
    expect(ledger).toMatchObject({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      orderId: ORDER_ID,
      operationKey: KEY,
      paymentId: result.paymentId,
      originalPaymentId: result.paymentId,
      amount: { amount: '10.5', currencyCode: 'USD', currencyDecimalPlaces: 2 },
    })
    expect(ledgerReads(tx)[0][1]).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID, orderId: ORDER_ID, operationKey: KEY })
    expect(emitCrudSideEffects).toHaveBeenCalledTimes(1)
  })

  it('answers a replay of 10.00 after 10 with the existing id and writes, emits, notifies and logs nothing', async () => {
    const { em, tx } = buildEm({ inTransaction: { paymentId: PAYMENT_ID, amount: { amount: '10', currencyCode: 'USD', currencyDecimalPlaces: 2 } } })
    const { ctx } = buildCtx(em)
    const result = await create(ctx, { operationKey: KEY, amount: '10.00', documentStatusEntryId: CONFIRMED_ENTRY_ID })
    expect(result).toEqual({ paymentId: PAYMENT_ID, duplicate: true })
    expect(tx.create).not.toHaveBeenCalled()
    expect(tx.persist).not.toHaveBeenCalled()
    expect(tx.flush).not.toHaveBeenCalled()
    expectNoEffects()
    await expect(handler().buildLog!({ result, snapshots: {}, input: {}, ctx } as never)).resolves.toEqual({ skipLog: true })
    await expect(handler().captureAfter!({} as never, result as never, ctx)).resolves.toBeNull()
  })

  it.each([
    ['amount', { amount: '11' }],
    ['currency', { currencyCode: 'EUR' }],
  ])('answers 409 payment_operation_key_conflict on a different %s and reports it', async (_label, override) => {
    const { em, tx } = buildEm({ inTransaction: { paymentId: PAYMENT_ID, amount: { amount: '10', currencyCode: 'USD', currencyDecimalPlaces: 2 } } })
    const { ctx } = buildCtx(em)
    await expect(create(ctx, { operationKey: KEY, ...override })).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_operation_key_conflict', error: 'sales.payments.operation_key_conflict' },
    })
    expect(reportTelemetryError).toHaveBeenCalledWith(
      expect.objectContaining({ status: 409 }),
      expect.objectContaining({ module: 'sales', code: 'sales.payment_operation_key_conflict' }),
    )
    expect(tx.create).not.toHaveBeenCalled()
    expectNoEffects()
  })

  it('answers 409 payment_operation_key_retired once the keyed payment was removed, and creates nothing', async () => {
    const { em, tx } = buildEm({ inTransaction: { paymentId: null, amount: { amount: '10', currencyCode: 'USD', currencyDecimalPlaces: 2 } } })
    const { ctx } = buildCtx(em)
    await expect(create(ctx, { operationKey: KEY })).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_operation_key_retired' },
    })
    expect(reportTelemetryError).not.toHaveBeenCalled()
    expect(tx.create).not.toHaveBeenCalled()
    expectNoEffects()
  })

  it.each([PAYMENT_OPERATION_KEY_INDEX, PAYMENT_OPERATION_KEY_LEDGER_UNIQUE])(
    'answers a unique violation on %s from a fresh read of the ledger, without emitting the rolled-back status change',
    async (constraint) => {
      const { em, tx } = buildEm({ afterRollback: { paymentId: PAYMENT_ID, amount: { amount: '10', currencyCode: 'USD', currencyDecimalPlaces: 2 } } })
      em.transactional.mockImplementation(async (callback: (trx: unknown) => Promise<unknown>) => {
        await callback(tx)
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505', constraint })
      })
      const { ctx } = buildCtx(em)
      const result = await create(ctx, { operationKey: KEY, documentStatusEntryId: CONFIRMED_ENTRY_ID })
      expect(result).toEqual({ paymentId: PAYMENT_ID, duplicate: true })
      expect(ledgerReads(em)).toHaveLength(1)
      expectNoEffects()
    },
  )

  it('answers 409 conflict when the order holds the key on a payment moved in from another order', async () => {
    const violation = Object.assign(new Error('duplicate key'), { code: '23505', constraint: PAYMENT_OPERATION_KEY_INDEX })
    const { em } = buildEm({ afterRollback: null })
    em.transactional.mockRejectedValue(violation)
    await expect(create(buildCtx(em).ctx, { operationKey: KEY })).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_operation_key_conflict' },
    })
    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
  })

  it('rethrows a ledger violation it cannot answer from the ledger, and any other violation', async () => {
    const violation = Object.assign(new Error('duplicate key'), { code: '23505', constraint: PAYMENT_OPERATION_KEY_LEDGER_UNIQUE })
    const { em } = buildEm({ afterRollback: null })
    em.transactional.mockRejectedValue(violation)
    await expect(create(buildCtx(em).ctx, { operationKey: KEY })).rejects.toBe(violation)

    const other = Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'sales_orders_number_unique' })
    const { em: otherEm } = buildEm({ afterRollback: { paymentId: PAYMENT_ID, amount: { amount: '10', currencyCode: 'USD', currencyDecimalPlaces: 2 } } })
    otherEm.transactional.mockRejectedValue(other)
    await expect(create(buildCtx(otherEm).ctx, { operationKey: KEY })).rejects.toBe(other)
    await expect(create(buildCtx(otherEm).ctx, {})).rejects.toBe(other)
    expect(ledgerReads(otherEm)).toHaveLength(0)
  })

  it('refuses a fresh keyed create whose currency the tenant cannot resolve, but still answers a replay', async () => {
    const { em, tx } = buildEm()
    await expect(create(buildCtx(em, { currencies: {} }).ctx, { operationKey: KEY })).rejects.toMatchObject({
      status: 400,
      body: { code: 'payment_operation_key_currency_unresolved' },
    })
    expect(tx.create).not.toHaveBeenCalled()

    const recorded = buildEm({ inTransaction: { paymentId: PAYMENT_ID, amount: { amount: '10', currencyCode: 'USD', currencyDecimalPlaces: 2 } } })
    await expect(create(buildCtx(recorded.em, { currencies: {} }).ctx, { operationKey: KEY })).resolves.toEqual({
      paymentId: PAYMENT_ID,
      duplicate: true,
    })
  })

  it('answers a replay even when its payment status no longer resolves, but refuses that status on a fresh keyed or unkeyed create', async () => {
    const staleStatusEntryId = '77777777-7777-4777-8777-777777777777'
    const recorded = buildEm({ inTransaction: { paymentId: PAYMENT_ID, amount: { amount: '10', currencyCode: 'USD', currencyDecimalPlaces: 2 } } })
    await expect(create(buildCtx(recorded.em).ctx, { operationKey: KEY, statusEntryId: staleStatusEntryId })).resolves.toEqual({
      paymentId: PAYMENT_ID,
      duplicate: true,
    })
    expect(recorded.tx.create).not.toHaveBeenCalled()
    expectNoEffects()

    const fresh = buildEm()
    await expect(create(buildCtx(fresh.em).ctx, { operationKey: KEY, statusEntryId: staleStatusEntryId })).rejects.toMatchObject({
      status: 400,
      body: { error: 'sales.documents.detail.statusInvalid' },
    })
    expect(ledgerReads(fresh.tx)).toHaveLength(1)
    expect(fresh.tx.create).not.toHaveBeenCalled()

    const unkeyed = buildEm()
    await expect(create(buildCtx(unkeyed.em).ctx, { statusEntryId: staleStatusEntryId })).rejects.toMatchObject({
      status: 400,
      body: { error: 'sales.documents.detail.statusInvalid' },
    })
    expect(ledgerReads(unkeyed.tx)).toHaveLength(0)
    expect(unkeyed.tx.create).not.toHaveBeenCalled()
  })

  it('reports a currency that does not match the order before an unresolvable one', async () => {
    const { em } = buildEm()
    await expect(create(buildCtx(em, { currencies: {} }).ctx, { operationKey: KEY, currencyCode: 'EUR' })).rejects.toMatchObject({
      status: 400,
      body: { error: 'sales.payments.currency_mismatch' },
    })
  })

  it('surfaces a failed currency lookup as an error that a retry can clear, not a 400', async () => {
    const { em, tx } = buildEm()
    const { ctx, currencyPrecisionService } = buildCtx(em)
    currencyPrecisionService.getCurrency.mockRejectedValue(new Error('connection reset'))
    await expect(create(ctx, { operationKey: KEY })).rejects.toMatchObject({ name: 'CurrencyNotResolvedError' })
    expect(tx.create).not.toHaveBeenCalled()
  })
})

function keyedPayment(operationKey: string | null = KEY) {
  return {
    id: PAYMENT_ID,
    order: { id: ORDER_ID },
    paymentMethod: null,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    paymentReference: 'gw-1',
    operationKey,
    statusEntryId: null,
    status: null,
    amount: '10',
    currencyCode: 'USD',
    capturedAmount: '0',
    refundedAmount: '0',
    receivedAt: null,
    capturedAt: null,
    metadata: null,
    allocations: [],
  }
}

function paymentSnapshot(operationKey?: string): PaymentSnapshot {
  return {
    id: PAYMENT_ID,
    orderId: ORDER_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    paymentMethodId: null,
    paymentReference: 'gw-1',
    ...(operationKey ? { operationKey } : {}),
    statusEntryId: null,
    status: null,
    amount: 10,
    amountExact: '10',
    currencyCode: 'USD',
    capturedAmount: 0,
    refundedAmount: 0,
    receivedAt: null,
    capturedAt: null,
    metadata: null,
    allocations: [],
  }
}

function ledgerUpdates(target: { nativeUpdate: jest.Mock }) {
  return target.nativeUpdate.mock.calls.filter(([entity]) => entity === SalesPaymentOperationKey)
}

const RETIRE_WHERE = { tenantId: TENANT_ID, organizationId: ORG_ID, paymentId: { $in: [PAYMENT_ID] } }
const RELINK_WHERE = { tenantId: TENANT_ID, organizationId: ORG_ID, originalPaymentId: PAYMENT_ID, operationKey: KEY, paymentId: null }

describe('the payment operation key ledger follows the payment row', () => {
  beforeAll(async () => {
    await import('../payments')
  })

  function stubPayment(payment: ReturnType<typeof keyedPayment> | null) {
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === SalesOrder) return makeOrder()
      if (entity === SalesPayment) return payment
      return null
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('snapshots carry the key only for a keyed payment', async () => {
    stubPayment(keyedPayment())
    expect((await loadPaymentSnapshot({} as never, PAYMENT_ID))?.operationKey).toBe(KEY)
    stubPayment(keyedPayment(null))
    expect(await loadPaymentSnapshot({} as never, PAYMENT_ID)).not.toHaveProperty('operationKey')
  })

  it('undo of a keyed create retires the key before the payment row is removed', async () => {
    const payment = keyedPayment()
    stubPayment(payment)
    const { em, tx } = buildEm()
    const { ctx } = buildCtx(em)
    await handler().undo!({ logEntry: { commandPayload: { undo: { after: paymentSnapshot(KEY) } } }, ctx } as never)
    expect(ledgerUpdates(tx)).toHaveLength(1)
    expect(ledgerUpdates(tx)[0][1]).toEqual(RETIRE_WHERE)
    expect(ledgerUpdates(tx)[0][2]).toMatchObject({ paymentId: null })
    expect(tx.remove).toHaveBeenCalledWith(payment)
    expect(tx.nativeUpdate.mock.invocationCallOrder[0]).toBeLessThan(tx.remove.mock.invocationCallOrder[0])
  })

  it('undo of an unkeyed create touches no ledger row', async () => {
    stubPayment(keyedPayment(null))
    const { em, tx } = buildEm()
    await handler().undo!({ logEntry: { commandPayload: { undo: { after: paymentSnapshot() } } }, ctx: buildCtx(em).ctx } as never)
    expect(tx.remove).toHaveBeenCalled()
    expect(ledgerUpdates(tx)).toHaveLength(0)
  })

  it('redo of a keyed create restores the original id and key and re-links the ledger', async () => {
    stubPayment(null)
    const { em, tx } = buildEm()
    const result = await handler().redo!({ logEntry: { commandPayload: { undo: { after: paymentSnapshot(KEY) } } }, ctx: buildCtx(em).ctx } as never)
    expect(result).toMatchObject({ paymentId: PAYMENT_ID })
    expect(createdEntities(tx, SalesPayment)[0]).toMatchObject({ id: PAYMENT_ID })
    const restored = tx.create.mock.results.find((entry, index) => tx.create.mock.calls[index][0] === SalesPayment)?.value
    expect(restored.operationKey).toBe(KEY)
    expect(ledgerUpdates(tx)).toHaveLength(1)
    expect(ledgerUpdates(tx)[0][1]).toEqual(RELINK_WHERE)
    expect(ledgerUpdates(tx)[0][2]).toMatchObject({ paymentId: PAYMENT_ID })
  })

  it('a restore of an unkeyed or pre-key snapshot neither sets a key nor touches the ledger', async () => {
    stubPayment(null)
    const em = { create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })), getReference: jest.fn(), flush: jest.fn(), persist: jest.fn(), remove: jest.fn(), nativeUpdate: jest.fn(), nativeDelete: jest.fn() }
    await restorePaymentSnapshot(em as never, paymentSnapshot())
    expect(em.create.mock.results[0].value.operationKey).toBeUndefined()
    expect(ledgerUpdates(em)).toHaveLength(0)
  })

  it('sales.payments.delete retires the key in its transaction, and its undo re-links it', async () => {
    const deleteHandler = commandRegistry.get('sales.payments.delete')!
    stubPayment(keyedPayment())
    const { em, tx } = buildEm()
    await deleteHandler.execute!({ id: PAYMENT_ID, tenantId: TENANT_ID, organizationId: ORG_ID }, buildCtx(em).ctx)
    expect(ledgerUpdates(tx)).toHaveLength(1)
    expect(ledgerUpdates(tx)[0][1]).toEqual(RETIRE_WHERE)
    expect(tx.nativeUpdate.mock.invocationCallOrder[0]).toBeLessThan(tx.remove.mock.invocationCallOrder.at(-1)!)

    stubPayment(null)
    const undone = buildEm()
    await deleteHandler.undo!({ logEntry: { commandPayload: { undo: { before: paymentSnapshot(KEY) } } }, ctx: buildCtx(undone.em).ctx } as never)
    expect(ledgerUpdates(undone.tx)).toHaveLength(1)
    expect(ledgerUpdates(undone.tx)[0][1]).toEqual(RELINK_WHERE)
  })

  it('sales.payments.delete of an unkeyed payment touches no ledger row', async () => {
    stubPayment(keyedPayment(null))
    const { em, tx } = buildEm()
    await commandRegistry.get('sales.payments.delete')!.execute!({ id: PAYMENT_ID, tenantId: TENANT_ID, organizationId: ORG_ID }, buildCtx(em).ctx)
    expect(tx.remove).toHaveBeenCalled()
    expect(ledgerUpdates(tx)).toHaveLength(0)
  })
})
