/** @jest-environment node */

/**
 * A payment and its order always share one currency. The rule holds for every
 * write: creating, updating, undoing and redoing a payment, and changing the
 * currency of an order that already has payments.
 */

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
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

type Row = Record<string, unknown>
type World = { orders: Row[]; payments: Row[]; allocations: Row[] }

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
    findOne: jest.fn(async (entity: unknown, where: Row) => {
      const rows = entity === SalesOrder ? world.orders : entity === SalesPayment ? world.payments : []
      return rows.find((row) => row.id === where.id) ?? null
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
    await run('sales.payments.update', world, { id: PAYMENT_ID, orderId: EUR_ORDER_ID, currencyCode: 'EUR' })
    expect(world.payments[0].currencyCode).toBe('EUR')
    expect(refId(world.payments[0].order)).toBe(EUR_ORDER_ID)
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
})

describe('undo and redo of a payment', () => {
  const snapshot = (currencyCode: string) => ({
    id: PAYMENT_ID, ...scope, orderId: USD_ORDER_ID, paymentMethodId: null, paymentReference: null,
    statusEntryId: null, status: null, amount: 100, currencyCode, capturedAmount: 0, refundedAmount: 0,
    receivedAt: null, capturedAt: null, metadata: null, allocations: [],
  })

  it.each(['JPY', 'USD'])('undoing an update back to %s follows the order currency', async (currencyCode) => {
    const world = buildWorld({ order: 'USD' })
    const undo = commandRegistry.get('sales.payments.update')!.undo!({
      input: {},
      ctx: buildContext(world).ctx,
      logEntry: { commandPayload: { undo: { before: snapshot(currencyCode), after: snapshot('USD') } } },
    } as never)
    if (currencyCode === 'USD') await expect(undo).resolves.toBeUndefined()
    else await expect(undo).rejects.toMatchObject(MISMATCH)
    expect(world.payments[0].currencyCode).toBe('USD')
  })

  it('does not redo a payment whose order has moved to another currency', async () => {
    const world = buildWorld()
    world.orders[0].currencyCode = 'EUR'
    await expect(commandRegistry.get('sales.payments.create')!.redo!({
      input: {},
      ctx: buildContext(world).ctx,
      logEntry: { resourceId: PAYMENT_ID, snapshotAfter: snapshot('USD') },
    } as never)).rejects.toMatchObject(MISMATCH)
    expect(world.payments).toHaveLength(0)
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

  it('accepts the unchanged currency with payments and a new currency without payments', async () => {
    const paid = buildWorld({ order: 'USD' })
    await run('sales.orders.update', paid, { id: USD_ORDER_ID, currencyCode: 'USD' })
    expect(paid.orders[0].currencyCode).toBe('USD')

    const unpaid = buildWorld()
    await run('sales.orders.update', unpaid, { id: USD_ORDER_ID, currencyCode: 'EUR' })
    expect(unpaid.orders[0].currencyCode).toBe('EUR')
  })
})
