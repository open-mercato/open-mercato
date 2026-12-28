/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { asValue, createContainer } from 'awilix'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { SalesOrder, SalesPayment, SalesPaymentOperationKey } from '../../data/entities'

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_order: 'sales.sales_order',
      sales_order_line: 'sales.sales_order_line',
      sales_order_adjustment: 'sales.sales_order_adjustment',
    },
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => undefined),
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
}))

type FindOptions = { lockMode?: LockMode; refresh?: boolean }

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (em: FakeEm, entity: unknown, where: Record<string, unknown>) => em.find(entity, where)),
  findOneWithDecryption: jest.fn(async (em: FakeEm, entity: unknown, where: unknown, options?: FindOptions) =>
    em.findOne(entity, where, options),
  ),
}))

const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const TRUSTED_OPTIONS = { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID }

type FakeEm = {
  findOne: jest.Mock
  find: jest.Mock
  create: jest.Mock
  persist: jest.Mock
  remove: jest.Mock
  flush: jest.Mock
  clear: jest.Mock
  nativeDelete: jest.Mock
  nativeUpdate: jest.Mock
  getUnitOfWork: jest.Mock
  getReference: jest.Mock
  begin: jest.Mock
  commit: jest.Mock
  rollback: jest.Mock
  transactional: (cb: (tx: FakeEm) => Promise<void>) => Promise<void>
  fork: () => FakeEm
}

function createFakeEm(existingOrder: Record<string, unknown> | null): FakeEm {
  const em: FakeEm = {
    findOne: jest.fn(async (entity: unknown) => (entity === SalesOrder ? existingOrder : null)),
    find: jest.fn(async () => []),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn(async () => undefined),
    clear: jest.fn(),
    nativeDelete: jest.fn(async () => 0),
    nativeUpdate: jest.fn(async () => 0),
    getUnitOfWork: jest.fn(() => ({ unsetIdentity: jest.fn() })),
    getReference: jest.fn(),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    transactional: async (cb) => { await cb(em) },
    fork: () => em,
  }
  return em
}

function buildOrderSnapshot(status: string) {
  return {
    order: {
      id: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      orderNumber: 'ORDER-1001',
      statusEntryId: null,
      status,
      fulfillmentStatusEntryId: null,
      fulfillmentStatus: null,
      paymentStatusEntryId: null,
      paymentStatus: null,
      customerEntityId: null,
      customerContactId: null,
      customerSnapshot: null,
      billingAddressId: null,
      shippingAddressId: null,
      billingAddressSnapshot: null,
      shippingAddressSnapshot: null,
      currencyCode: 'USD',
      exchangeRate: null,
      taxStrategyKey: null,
      discountStrategyKey: null,
      taxInfo: null,
      shippingMethodId: null,
      shippingMethodCode: null,
      deliveryWindowId: null,
      deliveryWindowCode: null,
      paymentMethodId: null,
      paymentMethodCode: null,
      channelId: null,
      placedAt: null,
      expectedDeliveryAt: null,
      dueAt: null,
      comments: null,
      internalNotes: null,
      shippingMethodSnapshot: null,
      deliveryWindowSnapshot: null,
      paymentMethodSnapshot: null,
      metadata: null,
      customFieldSetId: null,
      subtotalNetAmount: '0',
      subtotalGrossAmount: '0',
      discountTotalAmount: '0',
      taxTotalAmount: '0',
      shippingNetAmount: '0',
      shippingGrossAmount: '0',
      surchargeTotalAmount: '0',
      grandTotalNetAmount: '0',
      grandTotalGrossAmount: '0',
      paidTotalAmount: '0',
      refundedTotalAmount: '0',
      outstandingAmount: '0',
      totalsSnapshot: null,
      lineItemCount: 0,
    },
    lines: [],
    adjustments: [],
    addresses: [],
    notes: [],
    tags: [],
    shipments: [],
    payments: [],
  }
}

function existingOrder(status: string) {
  return {
    ...buildOrderSnapshot(status).order,
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    deletedAt: null,
  }
}

function buildCtx(em: FakeEm, method = 'POST'): CommandRuntimeContext {
  const container = createContainer()
  container.register({ em: asValue(em), dataEngine: asValue({}) })
  return {
    container,
    auth: { tenantId: TENANT_ID, orgId: ORG_ID, sub: 'user-1' },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request: new Request('https://example.test/api/sales/orders', { method }),
  } as unknown as CommandRuntimeContext
}

async function undo(commandId: string, status: string, em: FakeEm) {
  const handler = commandRegistry.get(commandId)!
  await handler.undo!({
    logEntry: { payload: { undo: { before: buildOrderSnapshot(status) } } } as never,
    ctx: buildCtx(em),
  })
}

function emitted(): Array<{ id: string; payload: Record<string, unknown>; options: unknown }> {
  return emitSalesEventMock.mock.calls.map((call) => ({
    id: call[0] as string,
    payload: call[1] as Record<string, unknown>,
    options: call[2],
  }))
}

describe('sales order lifecycle events on undo and delete', () => {
  beforeAll(async () => {
    await import('../documents')
  })

  beforeEach(() => {
    emitSalesEventMock.mockClear()
  })

  it('emits a persistent sales.order.deleted with trusted scope after deleting an order', async () => {
    const order = existingOrder('confirmed')
    const em = createFakeEm(order)

    await commandRegistry.get('sales.orders.delete')!.execute({ id: ORDER_ID }, buildCtx(em, 'DELETE'))

    expect(em.remove).toHaveBeenCalledWith(order)
    expect(emitted()).toEqual([
      {
        id: 'sales.order.deleted',
        payload: { id: ORDER_ID, orderId: ORDER_ID, orderNumber: 'ORDER-1001', tenantId: TENANT_ID, organizationId: ORG_ID },
        options: TRUSTED_OPTIONS,
      },
    ])
    expect(em.commit.mock.invocationCallOrder[0]).toBeLessThan(emitSalesEventMock.mock.invocationCallOrder[0])
  })

  it('does not emit sales.order.deleted when the delete fails', async () => {
    const em = createFakeEm(existingOrder('confirmed'))
    em.findOne.mockResolvedValueOnce(existingOrder('confirmed')).mockResolvedValueOnce(null)

    await expect(
      commandRegistry.get('sales.orders.delete')!.execute({ id: ORDER_ID }, buildCtx(em, 'DELETE')),
    ).rejects.toMatchObject({ status: 404 })

    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })

  it('undo of a delete recreates a confirmed order and emits sales.order.revived then sales.order.confirmed', async () => {
    await undo('sales.orders.delete', 'confirmed', createFakeEm(null))

    expect(emitted()).toEqual([
      {
        id: 'sales.order.revived',
        payload: expect.objectContaining({ orderId: ORDER_ID, previousStatus: null, status: 'confirmed' }),
        options: TRUSTED_OPTIONS,
      },
      {
        id: 'sales.order.confirmed',
        payload: expect.objectContaining({ orderId: ORDER_ID, previousStatus: null, status: 'confirmed' }),
        options: TRUSTED_OPTIONS,
      },
    ])
  })

  it('undo of a delete of a cancelled order emits sales.order.cancelled only', async () => {
    await undo('sales.orders.delete', 'canceled', createFakeEm(null))

    expect(emitted().map((event) => event.id)).toEqual(['sales.order.cancelled'])
  })

  it('undo of a delete emits sales.order.revived for a live non-confirmed order', async () => {
    await undo('sales.orders.delete', 'draft', createFakeEm(null))

    expect(emitted()).toEqual([
      {
        id: 'sales.order.revived',
        payload: expect.objectContaining({ orderId: ORDER_ID, previousStatus: null, status: 'draft' }),
        options: TRUSTED_OPTIONS,
      },
    ])
  })

  it('undo of a cancellation emits sales.order.revived and sales.order.confirmed', async () => {
    await undo('sales.orders.update', 'confirmed', createFakeEm(existingOrder('canceled')))

    expect(emitted()).toEqual([
      {
        id: 'sales.order.revived',
        payload: expect.objectContaining({ orderId: ORDER_ID, previousStatus: 'canceled', status: 'confirmed', tenantId: TENANT_ID, organizationId: ORG_ID }),
        options: TRUSTED_OPTIONS,
      },
      {
        id: 'sales.order.confirmed',
        payload: expect.objectContaining({ orderId: ORDER_ID, previousStatus: 'canceled', status: 'confirmed' }),
        options: TRUSTED_OPTIONS,
      },
    ])
  })

  it('undo of a revival emits sales.order.cancelled', async () => {
    await undo('sales.orders.update', 'canceled', createFakeEm(existingOrder('on_hold')))

    expect(emitted()).toEqual([
      {
        id: 'sales.order.cancelled',
        payload: expect.objectContaining({ previousStatus: 'on_hold', status: 'canceled' }),
        options: TRUSTED_OPTIONS,
      },
    ])
  })

  it('undo that reverts a cancellation to an intermediate status emits only sales.order.revived', async () => {
    await undo('sales.orders.update', 'on_hold', createFakeEm(existingOrder('cancelled')))

    expect(emitted().map((event) => event.id)).toEqual(['sales.order.revived'])
  })

  it.each([
    'sales.orders.lines.upsert',
    'sales.orders.lines.delete',
    'sales.orders.adjustments.upsert',
    'sales.orders.adjustments.delete',
  ])('%s undo emits the lifecycle event of the status it restores', async (commandId) => {
    await undo(commandId, 'confirmed', createFakeEm(existingOrder('draft')))

    expect(emitted().map((event) => event.id)).toEqual(['sales.order.confirmed'])
  })

  it('undo that keeps the status emits nothing', async () => {
    await undo('sales.orders.update', 'confirmed', createFakeEm(existingOrder('confirmed')))

    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })

  it('deleting an order retires the operation keys of its keyed payments before the payments are deleted', async () => {
    const paymentId = '44444444-4444-4444-8444-444444444444'
    const em = createFakeEm(existingOrder('confirmed'))
    em.find.mockImplementation(async (entity: unknown, where?: Record<string, unknown>) =>
      entity === SalesPayment && where && 'operationKey' in where ? [{ id: paymentId }] : [],
    )

    await commandRegistry.get('sales.orders.delete')!.execute({ id: ORDER_ID }, buildCtx(em, 'DELETE'))

    const retire = em.nativeUpdate.mock.calls.findIndex(([entity]) => entity === SalesPaymentOperationKey)
    expect(em.nativeUpdate.mock.calls[retire]).toEqual([
      SalesPaymentOperationKey,
      { tenantId: TENANT_ID, organizationId: ORG_ID, paymentId: { $in: [paymentId] } },
      expect.objectContaining({ paymentId: null }),
    ])
    const paymentDelete = em.nativeDelete.mock.calls.findIndex(([entity]) => entity === SalesPayment)
    expect(em.nativeUpdate.mock.invocationCallOrder[retire]).toBeLessThan(em.nativeDelete.mock.invocationCallOrder[paymentDelete])
  })
})
