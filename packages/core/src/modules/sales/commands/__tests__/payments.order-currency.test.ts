/** @jest-environment node */

/**
 * A payment, its allocations and the orders they name share one currency. The rule
 * holds for every write: creating, updating, undoing and redoing a payment, and
 * changing or restoring the currency of an order that already has payments.
 */

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { SalesOrder, SalesPayment, SalesPaymentAllocation } from '../../data/entities'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
import { createSalesDocumentLockKyselyFixture } from './salesDocumentLockFixture'
import '../documents'
import '../payments'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string) => key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em, entity, where, options) => em.findOne(entity, where, options)),
  findWithDecryption: jest.fn((em, entity, where, options) => em.find(entity, where, options)),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/custom-fields'),
  loadCustomFieldValues: jest.fn().mockResolvedValue({}),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('../../../notifications/lib/notificationService', () => ({
  resolveNotificationService: jest.fn().mockReturnValue({ createForFeature: jest.fn() }),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const PAYMENT_ID = '33333333-3333-4333-8333-333333333333'
const USD_ORDER_ID = 'a0000000-0000-4000-8000-00000000000a'
const EUR_ORDER_ID = 'b0000000-0000-4000-8000-00000000000b'
const scope = { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }
const MISMATCH = { status: 400, body: { error: 'sales.payments.currency_mismatch' } }
const LOCKED = { status: 400, body: { error: 'sales.documents.detail.currencyLocked' } }

const CONFLICT = { status: 409, body: { code: OPTIMISTIC_LOCK_CONFLICT_CODE } }

type Row = Record<string, unknown>
type World = { orders: Row[]; payments: Row[]; allocations: Row[]; onPaymentLock?: (payment: Row) => void }

const refId = (value: unknown): unknown =>
  value && typeof value === 'object' && 'id' in value ? value.id : value

function makeOrder(id: string, currencyCode: string): Row {
  return {
    id, ...scope, orderNumber: 'O-1', status: null, currencyCode, grandTotalGrossAmount: '100',
    paymentMethodId: null, deletedAt: null, updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  }
}

function makePayment(order: Row | null, currencyCode = 'USD'): Row {
  return { id: PAYMENT_ID, ...scope, order, amount: '100', currencyCode, capturedAmount: '0', refundedAmount: '0', status: null, deletedAt: null }
}

function makeAllocation(order: Row | null, currencyCode = 'USD'): Row {
  return { id: 'allocation-1', ...scope, order, invoice: null, payment: { id: PAYMENT_ID }, amount: '100', currencyCode }
}

function buildWorld(payment?: { order: 'USD' | null; currencyCode?: string }): World {
  const orders = [makeOrder(USD_ORDER_ID, 'USD'), makeOrder(EUR_ORDER_ID, 'EUR')]
  if (!payment) return { orders, payments: [], allocations: [] }
  const order = payment.order ? orders[0] : null
  return {
    orders,
    payments: [makePayment(order, payment.currencyCode)],
    allocations: [makeAllocation(order, payment.currencyCode)],
  }
}

function buildContext(world: World): { ctx: CommandRuntimeContext; em: { flush: jest.Mock } } {
  const em = {
    findOne: jest.fn(async (entity: unknown, where: Row, options?: Row) => {
      const rows = entity === SalesOrder ? world.orders : entity === SalesPayment ? world.payments : []
      const row = rows.find((entry) => entry.id === where.id) ?? null
      if (row && entity === SalesPayment && options?.lockMode && options.refresh) world.onPaymentLock?.(row)
      return row
    }),
    find: jest.fn(async (entity: unknown, where: Row) => {
      const rows = entity === SalesPayment ? world.payments : entity === SalesPaymentAllocation ? world.allocations : []
      return rows.filter((row) =>
        (where.order === undefined || refId(row.order) === refId(where.order))
        && (where.payment === undefined || refId(row.payment) === refId(where.payment))
        && (where.tenantId === undefined || row.tenantId === where.tenantId)
        && (where.organizationId === undefined || row.organizationId === where.organizationId))
    }),
    create: jest.fn((entity: unknown, data: Row) => {
      const row = { id: PAYMENT_ID, ...data }
      if (entity === SalesPayment) world.payments.push(row)
      if (entity === SalesPaymentAllocation) world.allocations.push(row)
      return row
    }),
    persist: jest.fn(),
    remove: jest.fn((row: Row) => {
      world.allocations = world.allocations.filter((entry) => entry !== row)
    }),
    flush: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    getKysely: () => createSalesDocumentLockKyselyFixture(USD_ORDER_ID),
    nativeUpdate: jest.fn(async () => 1),
    nativeDelete: jest.fn(async () => 0),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    transactional: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work(em)),
    fork: (): unknown => em,
  }
  const services: Record<string, unknown> = {
    em,
    dataEngine: { markOrmEntityChange: jest.fn() },
    eventBus: { emitEvent: jest.fn(async () => undefined) },
    salesCalculationService: new DefaultSalesCalculationService(null),
  }
  const ctx = {
    container: { resolve: (name: string) => services[name] ?? {}, hasRegistration: (name: string) => name in services },
    auth: { tenantId: TENANT_ID, orgId: ORGANIZATION_ID, sub: 'user-1' },
    selectedOrganizationId: ORGANIZATION_ID,
    organizationIds: [ORGANIZATION_ID],
    organizationScope: null,
  } as unknown as CommandRuntimeContext
  return { ctx, em }
}

function run(commandId: string, world: World, input: Row) {
  return commandRegistry.get(commandId)!.execute({ ...scope, ...input }, buildContext(world).ctx)
}

describe('sales.payments.update keeps the payment in the currency of its order', () => {
  it('refuses another currency when the request leaves the order out', async () => {
    const world = buildWorld({ order: 'USD' })
    const { ctx, em } = buildContext(world)
    await expect(
      commandRegistry.get('sales.payments.update')!.execute({ id: PAYMENT_ID, ...scope, currencyCode: 'JPY' }, ctx),
    ).rejects.toMatchObject(MISMATCH)
    expect(world.payments[0].currencyCode).toBe('USD')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses another currency when the request names the order', async () => {
    await expect(
      run('sales.payments.update', buildWorld({ order: 'USD' }), { id: PAYMENT_ID, orderId: USD_ORDER_ID, currencyCode: 'JPY' }),
    ).rejects.toMatchObject(MISMATCH)
  })

  it('refuses a move to an order in another currency when the request leaves the currency out', async () => {
    await expect(
      run('sales.payments.update', buildWorld({ order: 'USD' }), { id: PAYMENT_ID, orderId: EUR_ORDER_ID }),
    ).rejects.toMatchObject(MISMATCH)
  })

  it.each([
    ['the same currency', { currencyCode: 'USD', amount: 40 }],
    ['no currency', { amount: 40 }],
  ])('accepts an update with %s', async (_name, input) => {
    const world = buildWorld({ order: 'USD' })
    await expect(run('sales.payments.update', world, { id: PAYMENT_ID, ...input })).resolves.toMatchObject({ paymentId: PAYMENT_ID })
    expect(world.payments[0]).toMatchObject({ amount: '40', currencyCode: 'USD' })
  })

  it('accepts a move to an order in another currency together with that currency', async () => {
    const world = buildWorld({ order: 'USD' })
    await run('sales.payments.update', world, { id: PAYMENT_ID, orderId: EUR_ORDER_ID, currencyCode: 'EUR', amount: 40 })
    expect(world.payments[0].currencyCode).toBe('EUR')
    expect(refId(world.payments[0].order)).toBe(EUR_ORDER_ID)
    expect(world.allocations).toHaveLength(1)
    expect(refId(world.allocations[0].order)).toBe(EUR_ORDER_ID)
    expect(world.allocations[0]).toMatchObject({ amount: '40', currencyCode: 'EUR' })
    expect(world.orders[0]).toMatchObject({ paidTotalAmount: '0', outstandingAmount: '100' })
    expect(world.orders[1]).toMatchObject({ paidTotalAmount: '40', outstandingAmount: '60' })
  })

  it.each([
    ['the previous order', 0],
    ['the new order', 1],
  ])('moves the single allocation on %s when only the order changes', async (_name, allocatedOrder) => {
    const world = buildWorld({ order: 'USD' })
    world.orders[1].currencyCode = 'USD'
    world.allocations[0].order = world.orders[allocatedOrder]
    await run('sales.payments.update', world, { id: PAYMENT_ID, orderId: EUR_ORDER_ID })
    expect(refId(world.allocations[0].order)).toBe(EUR_ORDER_ID)
    expect(world.orders[0]).toMatchObject({ paidTotalAmount: '0', outstandingAmount: '100' })
    expect(world.orders[1]).toMatchObject({ paidTotalAmount: '100', outstandingAmount: '0' })
  })

  it('leaves several allocations where they are when the payment moves', async () => {
    const world = buildWorld({ order: 'USD' })
    world.orders[1].currencyCode = 'USD'
    world.allocations.push({ ...makeAllocation(world.orders[0]), id: 'allocation-2' })
    await run('sales.payments.update', world, { id: PAYMENT_ID, orderId: EUR_ORDER_ID })
    expect(world.allocations.map((entry) => refId(entry.order))).toEqual([USD_ORDER_ID, USD_ORDER_ID])
  })

  it.each([
    ['an allocation that names an order in another currency', { orderId: EUR_ORDER_ID, amount: 10, currencyCode: 'USD' }],
    ['an allocation that leaves the order of the payment out', { amount: 10, currencyCode: 'EUR' }],
  ])('refuses %s', async (_name, allocation) => {
    const world = buildWorld({ order: 'USD' })
    await expect(
      run('sales.payments.update', world, { id: PAYMENT_ID, allocations: [allocation] }),
    ).rejects.toMatchObject(MISMATCH)
    expect(world.allocations).toEqual([makeAllocation(world.orders[0])])
  })

  it('accepts allocations in the currency of the order each of them names', async () => {
    const world = buildWorld({ order: 'USD' })
    await run('sales.payments.update', world, {
      id: PAYMENT_ID,
      allocations: [
        { orderId: USD_ORDER_ID, amount: 60, currencyCode: 'USD' },
        { orderId: EUR_ORDER_ID, amount: 30, currencyCode: 'EUR' },
      ],
    })
    expect(world.orders[0]).toMatchObject({ paidTotalAmount: '60' })
    expect(world.orders[1]).toMatchObject({ paidTotalAmount: '30' })
  })

  it('answers 409 when the payment moved to an order that is not locked', async () => {
    const world = buildWorld({ order: 'USD' })
    world.onPaymentLock = (payment) => { payment.order = world.orders[1] }
    const { ctx, em } = buildContext(world)
    await expect(
      commandRegistry.get('sales.payments.update')!.execute({ id: PAYMENT_ID, ...scope, amount: 40 }, ctx),
    ).rejects.toMatchObject(CONFLICT)
    expect(world.payments[0].amount).toBe('100')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('checks the currency stored when the payment is locked', async () => {
    const world = buildWorld({ order: 'USD' })
    world.onPaymentLock = (payment) => { payment.order = null; payment.currencyCode = 'EUR' }
    await expect(
      run('sales.payments.update', world, { id: PAYMENT_ID, orderId: USD_ORDER_ID }),
    ).rejects.toMatchObject(MISMATCH)
  })

  it.each([
    ['leaves order and currency out', {}],
    ['repeats the stored order, currency and allocations', {
      orderId: USD_ORDER_ID,
      currencyCode: 'JPY',
      allocations: [{ orderId: USD_ORDER_ID, amount: 100, currencyCode: 'JPY' }],
    }],
  ])('updates a payment that already differs from its order when the request %s', async (_name, input) => {
    const world = buildWorld({ order: 'USD', currencyCode: 'JPY' })
    await run('sales.payments.update', world, { id: PAYMENT_ID, refundedAmount: 25, ...input })
    expect(world.payments[0]).toMatchObject({ refundedAmount: '25', currencyCode: 'JPY' })
  })

  it('changes the amount of a payment that differs from its order and keeps the currency of its allocation', async () => {
    const world = buildWorld({ order: 'USD', currencyCode: 'JPY' })
    world.allocations[0].currencyCode = 'USD'
    await run('sales.payments.update', world, { id: PAYMENT_ID, amount: 40, currencyCode: 'JPY' })
    expect(world.payments[0]).toMatchObject({ amount: '40', currencyCode: 'JPY' })
    expect(world.allocations[0]).toMatchObject({ amount: '40', currencyCode: 'USD' })
  })

  it('brings a differing allocation back to the currency that the payment and its order share', async () => {
    const world = buildWorld({ order: 'USD' })
    world.allocations[0].currencyCode = 'JPY'
    await run('sales.payments.update', world, { id: PAYMENT_ID, amount: 40 })
    expect(world.allocations[0]).toMatchObject({ amount: '40', currencyCode: 'USD' })
  })

  it.each([
    ['another currency', { currencyCode: 'GBP' }],
    ['another order', { orderId: EUR_ORDER_ID }],
    ['a further allocation', {
      allocations: [
        { orderId: USD_ORDER_ID, amount: 50, currencyCode: 'JPY' },
        { orderId: USD_ORDER_ID, amount: 50, currencyCode: 'JPY' },
      ],
    }],
  ])('refuses %s for a payment that already differs from its order', async (_name, input) => {
    await expect(
      run('sales.payments.update', buildWorld({ order: 'USD', currencyCode: 'JPY' }), { id: PAYMENT_ID, ...input }),
    ).rejects.toMatchObject(MISMATCH)
  })

  it('leaves a payment without an order free to change its currency', async () => {
    const world = buildWorld({ order: null })
    await run('sales.payments.update', world, { id: PAYMENT_ID, currencyCode: 'JPY' })
    expect(world.payments[0].currencyCode).toBe('JPY')
  })
})

describe('sales.payments.create keeps the payment in the currency of its order', () => {
  it('refuses another currency and accepts the currency of the order', async () => {
    const world = buildWorld()
    await expect(
      run('sales.payments.create', world, { orderId: USD_ORDER_ID, amount: 10, currencyCode: 'JPY' }),
    ).rejects.toMatchObject(MISMATCH)
    expect(world.payments).toHaveLength(0)
    await run('sales.payments.create', world, { orderId: USD_ORDER_ID, amount: 10, currencyCode: 'USD' })
    expect(world.payments).toHaveLength(1)
  })

  it.each([
    ['USD', false],
    ['EUR', true],
  ])('allocates %s to an order in EUR: %s', async (currencyCode, accepted) => {
    const world = buildWorld()
    const created = run('sales.payments.create', world, {
      orderId: USD_ORDER_ID, amount: 10, currencyCode: 'USD',
      allocations: [{ orderId: EUR_ORDER_ID, amount: 10, currencyCode }],
    })
    if (accepted) await expect(created).resolves.toMatchObject({ paymentId: PAYMENT_ID })
    else await expect(created).rejects.toMatchObject(MISMATCH)
    expect(world.allocations).toHaveLength(accepted ? 1 : 0)
  })
})

describe('undo and redo of a payment', () => {
  const snapshot = (currencyCode: string, allocations: Row[] = []) => ({
    id: PAYMENT_ID, ...scope, orderId: USD_ORDER_ID, paymentMethodId: null, paymentReference: null,
    statusEntryId: null, status: null, amount: 100, currencyCode, capturedAmount: 0, refundedAmount: 0,
    receivedAt: null, capturedAt: null, metadata: null, allocations,
  })
  const allocationOnEurOrder = (currencyCode: string) => ({
    id: 'allocation-2', orderId: EUR_ORDER_ID, invoiceId: null, amount: 40, currencyCode, metadata: null,
  })
  const undoUpdate = (world: World, before: Row) => commandRegistry.get('sales.payments.update')!.undo!({
    input: {},
    ctx: buildContext(world).ctx,
    logEntry: { commandPayload: { undo: { before, after: snapshot('USD') } } },
  } as never)
  const redoCreate = (world: World, after: Row) => commandRegistry.get('sales.payments.create')!.redo!({
    input: {},
    ctx: buildContext(world).ctx,
    logEntry: { resourceId: PAYMENT_ID, snapshotAfter: after },
  } as never)

  it.each(['JPY', 'USD'])('undoing an update back to %s follows the order currency', async (currencyCode) => {
    const world = buildWorld({ order: 'USD' })
    const undo = undoUpdate(world, snapshot(currencyCode))
    if (currencyCode === 'USD') await expect(undo).resolves.toBeUndefined()
    else await expect(undo).rejects.toMatchObject(MISMATCH)
    expect(world.payments[0].currencyCode).toBe('USD')
  })

  it('does not redo a payment whose order has moved to another currency', async () => {
    const world = buildWorld()
    world.orders[0].currencyCode = 'EUR'
    await expect(redoCreate(world, snapshot('USD'))).rejects.toMatchObject(MISMATCH)
    expect(world.payments).toHaveLength(0)
  })

  it.each(['USD', 'EUR'])('undoing an update restores a %s allocation only on an order in that currency', async (currencyCode) => {
    const world = buildWorld({ order: 'USD' })
    const undo = undoUpdate(world, snapshot('USD', [allocationOnEurOrder(currencyCode)]))
    if (currencyCode === 'EUR') await expect(undo).resolves.toBeUndefined()
    else await expect(undo).rejects.toMatchObject(MISMATCH)
    expect(refId(world.allocations[0].order)).toBe(currencyCode === 'EUR' ? EUR_ORDER_ID : USD_ORDER_ID)
  })

  it.each(['USD', 'EUR'])('redoing a create restores a %s allocation only on an order in that currency', async (currencyCode) => {
    const world = buildWorld()
    const redo = redoCreate(world, snapshot('USD', [allocationOnEurOrder(currencyCode)]))
    if (currencyCode === 'EUR') await expect(redo).resolves.toMatchObject({ paymentId: PAYMENT_ID })
    else await expect(redo).rejects.toMatchObject(MISMATCH)
    expect(world.allocations).toHaveLength(currencyCode === 'EUR' ? 1 : 0)
  })

  it('undoes an update of a payment that differed from its order before and after it', async () => {
    const world = buildWorld({ order: 'USD', currencyCode: 'JPY' })
    world.payments[0].refundedAmount = '25'
    await undoUpdate(world, snapshot('JPY'))
    expect(world.payments[0]).toMatchObject({ refundedAmount: '0', currencyCode: 'JPY' })
  })

  it('does not restore a deleted payment that differs from its order', async () => {
    const world = buildWorld()
    await expect(commandRegistry.get('sales.payments.delete')!.undo!({
      input: {},
      ctx: buildContext(world).ctx,
      logEntry: { commandPayload: { undo: { before: snapshot('JPY') } } },
    } as never)).rejects.toMatchObject(MISMATCH)
    expect(world.payments).toHaveLength(0)
  })

  it('answers 409 when the payment moved to an order that is not locked', async () => {
    const world = buildWorld({ order: 'USD' })
    world.onPaymentLock = (payment) => { payment.order = world.orders[1] }
    await expect(undoUpdate(world, { ...snapshot('USD'), amount: 40 })).rejects.toMatchObject(CONFLICT)
    expect(world.payments[0].amount).toBe('100')
  })
})

describe('sales.orders.update keeps the order in the currency of its payments', () => {
  it('refuses another currency while the order has a payment', async () => {
    const world = buildWorld({ order: 'USD' })
    await expect(run('sales.orders.update', world, { id: USD_ORDER_ID, currencyCode: 'EUR' })).rejects.toMatchObject(LOCKED)
    expect(world.orders[0].currencyCode).toBe('USD')
  })

  it('refuses another currency while a payment of another order is allocated to it', async () => {
    const world = buildWorld()
    world.allocations.push(makeAllocation(world.orders[0]))
    await expect(run('sales.orders.update', world, { id: USD_ORDER_ID, currencyCode: 'EUR' })).rejects.toMatchObject(LOCKED)
  })

  it.each([
    ['has a payment', true],
    ['has an allocation of another payment', false],
  ])('does not undo a currency change while the order %s in the current currency', async (_name, ownPayment) => {
    const world = buildWorld(ownPayment ? { order: 'USD' } : undefined)
    if (!ownPayment) world.allocations.push(makeAllocation(world.orders[0]))
    await expect(commandRegistry.get('sales.orders.update')!.undo!({
      input: {},
      ctx: buildContext(world).ctx,
      logEntry: {
        commandPayload: {
          undo: { before: { order: { ...makeOrder(USD_ORDER_ID, 'EUR') }, lines: [], adjustments: [] } },
        },
      },
    } as never)).rejects.toMatchObject(LOCKED)
    expect(world.orders[0].currencyCode).toBe('USD')
  })

  it('accepts the unchanged currency with payments and a new currency without payments', async () => {
    const paid = buildWorld({ order: 'USD' })
    await run('sales.orders.update', paid, { id: USD_ORDER_ID, currencyCode: 'USD' })
    expect(paid.orders[0].currencyCode).toBe('USD')

    const unpaid = buildWorld()
    await run('sales.orders.update', unpaid, { id: USD_ORDER_ID, currencyCode: 'EUR' })
    expect(unpaid.orders[0].currencyCode).toBe('EUR')
  })
})
