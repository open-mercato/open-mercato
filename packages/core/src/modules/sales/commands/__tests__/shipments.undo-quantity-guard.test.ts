/** @jest-environment node */

/**
 * Regression tests for issue #13977:
 * - All shipment undo/redo restore paths (create redo, update undo, delete undo)
 *   must lock `sales_orders` then `sales_order_lines` (`PESSIMISTIC_WRITE`) and
 *   enforce remaining shippable quantity before restoring.
 * - `sales.shipments.update` must lock `sales_orders` and `sales_order_lines`
 *   (`lockOrderLines: true`) and refresh the shipment/order under the lock so
 *   parallel updates cannot exceed ordered quantity.
 */

import { LockMode } from '@mikro-orm/core'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesOrder, SalesOrderLine, SalesShipment, SalesShipmentItem } from '../../data/entities'
import type { ShipmentSnapshot } from '../shipments'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string) => key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn().mockResolvedValue(null),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn().mockResolvedValue({}),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn().mockResolvedValue(undefined),
  setRecordCustomFieldsBatch: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('../../lib/dictionaries', () => ({
  resolveDictionaryEntryValue: jest.fn().mockResolvedValue(null),
}))

jest.mock('../../lib/shipments/snapshots', () => ({
  coerceShipmentQuantity: (value: unknown) => (typeof value === 'number' ? value : Number(value) || 0),
  readShipmentItemsSnapshot: jest.fn().mockReturnValue([]),
  refreshShipmentItemsSnapshot: jest.fn().mockResolvedValue(undefined),
  buildShipmentItemSnapshots: jest.fn().mockReturnValue([]),
}))

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const LINE_ID = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'
const SHIPMENT_A_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const SHIPMENT_B_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

type MockShipment = { id: string; status: string | null; order?: unknown; tenantId?: string; organizationId?: string }
type MockItem = { id: string; shipment: { id: string }; orderLine: { id: string }; quantity: string }

function buildOrder() {
  return {
    id: ORDER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    deletedAt: null,
    currencyCode: 'USD',
    status: 'confirmed',
    paidTotalAmount: '0',
    refundedTotalAmount: '0',
    grandTotalGrossAmount: '1000',
  }
}

function buildSnapshot(overrides: Partial<ShipmentSnapshot> = {}): ShipmentSnapshot {
  return {
    id: SHIPMENT_A_ID,
    orderId: ORDER_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    shipmentNumber: 'SH-A',
    shippingMethodId: null,
    statusEntryId: null,
    status: 'shipped',
    carrierName: null,
    trackingNumbers: null,
    shippedAt: null,
    deliveredAt: null,
    weightValue: null,
    weightUnit: null,
    declaredValueNet: null,
    declaredValueGross: null,
    currencyCode: 'USD',
    notesText: null,
    metadata: null,
    items: [
      {
        id: 'item-a',
        orderLineId: LINE_ID,
        orderLineName: 'Widget',
        orderLineNumber: 1,
        quantity: 10,
        metadata: null,
      },
    ],
    ...overrides,
  }
}

function buildTx() {
  const lockCalls: Array<{ table: string; mode: string }> = []
  const executeTakeFirst = jest.fn().mockResolvedValue({ id: ORDER_ID })
  const makeQuery = (table: string) => {
    const query = {
      select: () => query,
      where: () => query,
      forNoKeyUpdate: () => {
        lockCalls.push({ table, mode: 'forNoKeyUpdate' })
        return query
      },
      executeTakeFirst,
    }
    return query
  }
  return {
    lockCalls,
    executeTakeFirst,
    getKysely: () => ({ selectFrom: (table: string) => makeQuery(table) }),
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
    nativeDelete: jest.fn().mockResolvedValue(0),
    create: jest.fn().mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    getReference: jest.fn().mockImplementation((_entity: unknown, id: unknown) => ({ id })),
  }
}

function buildCtx(tx: ReturnType<typeof buildTx>): CommandRuntimeContext {
  const em = {
    ...tx,
    fork: () => em,
    transactional: async (cb: (trx: ReturnType<typeof buildTx>) => Promise<unknown>) => cb(tx),
  }
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return { markOrmEntityChange: jest.fn() }
        throw new Error(`unexpected resolve ${name}`)
      },
    },
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    organizationScope: null,
  } as unknown as CommandRuntimeContext
}

function setupWorld(options: {
  order?: ReturnType<typeof buildOrder>
  lines: Array<{ id: string; lineNumber?: number; quantity: string; fulfilledQuantity: string; serviceId?: string | null; deletedAt?: Date | null }>
  shipments: MockShipment[]
  items: MockItem[]
  targetShipment?: MockShipment
}) {
  const order = options.order ?? buildOrder()
  ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === SalesOrder) return order
    if (entity === SalesShipment) return options.targetShipment ?? null
    return null
  })
  ;(findWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown, filter: Record<string, unknown>) => {
    if (entity === SalesOrderLine) return options.lines
    if (entity === SalesShipment) return options.shipments
    if (entity === SalesShipmentItem) {
      const shipmentFilter = filter?.shipment as { $in?: string[]; id?: string } | undefined
      if (shipmentFilter && Array.isArray(shipmentFilter.$in)) {
        const ids = new Set(shipmentFilter.$in)
        return options.items.filter((item) => ids.has(item.shipment.id))
      }
      if (shipmentFilter && typeof shipmentFilter.id === 'string') {
        return options.items.filter((item) => item.shipment.id === shipmentFilter.id)
      }
      return options.items
    }
    return []
  })
}

describe('shipment undo/redo and update quantity guards (issue #13977)', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../shipments')
  })

  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockReset()
    ;(findWithDecryption as jest.Mock).mockReset()
  })

  describe('deleteShipmentCommand.undo', () => {
    it('refuses with 409 when another active shipment has already consumed the remaining quantity', async () => {
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '10', serviceId: null }
      setupWorld({
        lines: [line],
        shipments: [{ id: SHIPMENT_B_ID, status: 'shipped' }],
        items: [{ id: 'item-b', shipment: { id: SHIPMENT_B_ID }, orderLine: { id: LINE_ID }, quantity: '10' }],
      })
      const tx = buildTx()
      const snapshot = buildSnapshot()

      await expect(
        commandRegistry.get('sales.shipments.delete')!.undo!({
          logEntry: { commandPayload: { undo: { before: snapshot } } },
          ctx: buildCtx(tx),
        } as never),
      ).rejects.toMatchObject({
        status: 409,
        body: { error: 'sales.shipments.undo_quantity_exceeded' },
      })

      expect(tx.lockCalls).toContainEqual({ table: 'sales_orders', mode: 'forNoKeyUpdate' })
      const lineLockCall = (findWithDecryption as jest.Mock).mock.calls.find(
        (call) => call[1] === SalesOrderLine && call[3]?.lockMode === LockMode.PESSIMISTIC_WRITE,
      )
      expect(lineLockCall).toBeDefined()
      expect(tx.executeTakeFirst.mock.invocationCallOrder[0]).toBeLessThan(
        (findWithDecryption as jest.Mock).mock.invocationCallOrder[0],
      )
      expect(tx.create).not.toHaveBeenCalled()
      expect(tx.flush).not.toHaveBeenCalled()
    })

    it('restores the deleted shipment when remaining quantity is available', async () => {
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '4', serviceId: null }
      setupWorld({
        lines: [line],
        shipments: [{ id: SHIPMENT_B_ID, status: 'shipped' }],
        items: [{ id: 'item-b', shipment: { id: SHIPMENT_B_ID }, orderLine: { id: LINE_ID }, quantity: '4' }],
      })
      const tx = buildTx()
      tx.find.mockResolvedValueOnce([]).mockResolvedValueOnce([line])
      const snapshot = buildSnapshot({
        items: [{ id: 'item-a', orderLineId: LINE_ID, orderLineName: 'Widget', orderLineNumber: 1, quantity: 6, metadata: null }],
      })

      await commandRegistry.get('sales.shipments.delete')!.undo!({
        logEntry: { commandPayload: { undo: { before: snapshot } } },
        ctx: buildCtx(tx),
      } as never)

      expect(tx.create).toHaveBeenCalledWith(SalesShipment, expect.objectContaining({ id: SHIPMENT_A_ID }))
      expect(tx.flush).toHaveBeenCalled()
    })

    it('refuses with 409 when an active restored shipment references a deleted order line', async () => {
      setupWorld({
        lines: [],
        shipments: [],
        items: [],
      })
      const tx = buildTx()
      const snapshot = buildSnapshot()

      await expect(
        commandRegistry.get('sales.shipments.delete')!.undo!({
          logEntry: { commandPayload: { undo: { before: snapshot } } },
          ctx: buildCtx(tx),
        } as never),
      ).rejects.toMatchObject({
        status: 409,
        body: { error: 'sales.shipments.undo_line_missing' },
      })
      expect(tx.flush).not.toHaveBeenCalled()
    })

    it('still allows restoring a canceled shipment even when another active shipment already shipped full qty', async () => {
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '10', serviceId: null }
      setupWorld({
        lines: [line],
        shipments: [{ id: SHIPMENT_B_ID, status: 'shipped' }],
        items: [{ id: 'item-b', shipment: { id: SHIPMENT_B_ID }, orderLine: { id: LINE_ID }, quantity: '10' }],
      })
      const tx = buildTx()
      tx.find.mockResolvedValueOnce([]).mockResolvedValueOnce([line])
      const snapshot = buildSnapshot({ status: 'canceled' })

      await commandRegistry.get('sales.shipments.delete')!.undo!({
        logEntry: { commandPayload: { undo: { before: snapshot } } },
        ctx: buildCtx(tx),
      } as never)

      expect(tx.create).toHaveBeenCalledWith(SalesShipment, expect.objectContaining({ id: SHIPMENT_A_ID }))
      expect(tx.flush).toHaveBeenCalled()
    })
  })

  describe('updateShipmentCommand.undo', () => {
    it('refuses with 409 when undoing an update would exceed remaining quantity across other active shipments', async () => {
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '10', serviceId: null }
      setupWorld({
        lines: [line],
        shipments: [
          { id: SHIPMENT_A_ID, status: 'shipped' },
          { id: SHIPMENT_B_ID, status: 'shipped' },
        ],
        items: [
          { id: 'item-a-current', shipment: { id: SHIPMENT_A_ID }, orderLine: { id: LINE_ID }, quantity: '2' },
          { id: 'item-b', shipment: { id: SHIPMENT_B_ID }, orderLine: { id: LINE_ID }, quantity: '8' },
        ],
      })
      const tx = buildTx()
      const before = buildSnapshot({
        items: [{ id: 'item-a', orderLineId: LINE_ID, orderLineName: 'Widget', orderLineNumber: 1, quantity: 10, metadata: null }],
      })

      await expect(
        commandRegistry.get('sales.shipments.update')!.undo!({
          logEntry: { commandPayload: { undo: { before } } },
          ctx: buildCtx(tx),
        } as never),
      ).rejects.toMatchObject({
        status: 409,
        body: { error: 'sales.shipments.undo_quantity_exceeded' },
      })

      expect(tx.lockCalls).toContainEqual({ table: 'sales_orders', mode: 'forNoKeyUpdate' })
      expect(tx.flush).not.toHaveBeenCalled()
    })

    it('excludes the shipment being reverted from shipped totals so valid update undo succeeds', async () => {
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '6', serviceId: null }
      setupWorld({
        lines: [line],
        shipments: [
          { id: SHIPMENT_A_ID, status: 'shipped' },
          { id: SHIPMENT_B_ID, status: 'shipped' },
        ],
        items: [
          { id: 'item-a-current', shipment: { id: SHIPMENT_A_ID }, orderLine: { id: LINE_ID }, quantity: '4' },
          { id: 'item-b', shipment: { id: SHIPMENT_B_ID }, orderLine: { id: LINE_ID }, quantity: '2' },
        ],
      })
      const tx = buildTx()
      tx.find.mockResolvedValueOnce([]).mockResolvedValueOnce([line])
      const before = buildSnapshot({
        items: [{ id: 'item-a', orderLineId: LINE_ID, orderLineName: 'Widget', orderLineNumber: 1, quantity: 8, metadata: null }],
      })

      await commandRegistry.get('sales.shipments.update')!.undo!({
        logEntry: { commandPayload: { undo: { before } } },
        ctx: buildCtx(tx),
      } as never)

      // 8 (restored A) + 2 (other shipment B) === 10 <= 10 -> allowed
      expect(tx.flush).toHaveBeenCalled()
    })

    it('refuses with 409 when undoing cancellation back to active exceeds remaining quantity', async () => {
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '10', serviceId: null }
      setupWorld({
        lines: [line],
        shipments: [
          { id: SHIPMENT_A_ID, status: 'canceled' },
          { id: SHIPMENT_B_ID, status: 'shipped' },
        ],
        items: [
          { id: 'item-a-current', shipment: { id: SHIPMENT_A_ID }, orderLine: { id: LINE_ID }, quantity: '10' },
          { id: 'item-b', shipment: { id: SHIPMENT_B_ID }, orderLine: { id: LINE_ID }, quantity: '10' },
        ],
      })
      const tx = buildTx()
      const before = buildSnapshot({ status: 'shipped' })

      await expect(
        commandRegistry.get('sales.shipments.update')!.undo!({
          logEntry: { commandPayload: { undo: { before } } },
          ctx: buildCtx(tx),
        } as never),
      ).rejects.toMatchObject({
        status: 409,
        body: { error: 'sales.shipments.undo_quantity_exceeded' },
      })
      expect(tx.flush).not.toHaveBeenCalled()
    })
  })

  describe('createShipmentCommand.redo', () => {
    it('refuses with 409 when another shipment took the remaining quantity before redo', async () => {
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '10', serviceId: null }
      setupWorld({
        lines: [line],
        shipments: [{ id: SHIPMENT_B_ID, status: 'shipped' }],
        items: [{ id: 'item-b', shipment: { id: SHIPMENT_B_ID }, orderLine: { id: LINE_ID }, quantity: '10' }],
      })
      const tx = buildTx()
      const after = buildSnapshot()

      await expect(
        commandRegistry.get('sales.shipments.create')!.redo!({
          input: {},
          ctx: buildCtx(tx),
          logEntry: { resourceId: SHIPMENT_A_ID, commandPayload: { undo: { after } }, snapshotAfter: after },
        } as never),
      ).rejects.toMatchObject({
        status: 409,
        body: { error: 'sales.shipments.undo_quantity_exceeded' },
      })

      expect(tx.lockCalls).toContainEqual({ table: 'sales_orders', mode: 'forNoKeyUpdate' })
      expect(tx.create).not.toHaveBeenCalled()
      expect(tx.flush).not.toHaveBeenCalled()
    })

    it('restores the shipment on redo when remaining quantity is available', async () => {
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '0', serviceId: null }
      setupWorld({
        lines: [line],
        shipments: [],
        items: [],
      })
      const tx = buildTx()
      tx.find.mockResolvedValueOnce([]).mockResolvedValueOnce([line])
      const after = buildSnapshot()

      const result = await commandRegistry.get('sales.shipments.create')!.redo!({
        input: {},
        ctx: buildCtx(tx),
        logEntry: { resourceId: SHIPMENT_A_ID, commandPayload: { undo: { after } }, snapshotAfter: after },
      } as never)

      expect(result).toEqual({ shipmentId: SHIPMENT_A_ID })
      expect(tx.flush).toHaveBeenCalled()
    })
  })

  describe('updateShipmentCommand.execute locking', () => {
    it('locks sales_orders and refreshes the shipment before checking capacity with PESSIMISTIC_WRITE on order lines', async () => {
      const order = buildOrder()
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '8', serviceId: null }
      const staleShipment = {
        id: SHIPMENT_A_ID,
        status: 'canceled',
        order,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }
      const freshShipment = {
        ...staleShipment,
        status: 'shipped',
      }
      setupWorld({
        order,
        lines: [line],
        shipments: [
          freshShipment,
          { id: SHIPMENT_B_ID, status: 'shipped' },
        ],
        items: [
          { id: 'item-a', shipment: { id: SHIPMENT_A_ID }, orderLine: { id: LINE_ID }, quantity: '2' },
          { id: 'item-b', shipment: { id: SHIPMENT_B_ID }, orderLine: { id: LINE_ID }, quantity: '8' },
        ],
      })
      let shipmentReads = 0
      ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) => {
        if (entity === SalesShipment) {
          shipmentReads += 1
          return shipmentReads === 1 ? staleShipment : freshShipment
        }
        if (entity === SalesOrder) return order
        return null
      })

      const tx = buildTx()

      // Even though initial read saw `canceled`, refreshing after acquiring the order lock
      // observes `shipped`, so increasing qty to 8 alongside B=8 must be rejected with 400.
      await expect(
        commandRegistry.get('sales.shipments.update')!.execute(
          {
            id: SHIPMENT_A_ID,
            orderId: ORDER_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            items: [{ orderLineId: LINE_ID, quantity: 8 }],
          },
          buildCtx(tx),
        ),
      ).rejects.toMatchObject({
        status: 400,
        body: { error: 'sales.shipments.quantity_exceeded' },
      })

      expect(tx.lockCalls).toContainEqual({ table: 'sales_orders', mode: 'forNoKeyUpdate' })
      const lineLockCall = (findWithDecryption as jest.Mock).mock.calls.find(
        (call) => call[1] === SalesOrderLine && call[3]?.lockMode === LockMode.PESSIMISTIC_WRITE,
      )
      expect(lineLockCall).toBeDefined()
      expect(tx.flush).not.toHaveBeenCalled()
    })
  })

  describe('restoreShipmentWithGuards — edge cases and order guards', () => {
    it('aggregates duplicate orderLineId entries in restored snapshots against remaining capacity', async () => {
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '4', serviceId: null }
      setupWorld({
        lines: [line],
        shipments: [{ id: SHIPMENT_B_ID, status: 'shipped' }],
        items: [{ id: 'item-b', shipment: { id: SHIPMENT_B_ID }, orderLine: { id: LINE_ID }, quantity: '4' }],
      })
      const tx = buildTx()
      // Two items referencing the same line: 4 + 3 = 7; 7 + 4 (already shipped) = 11 > 10
      const snapshot = buildSnapshot({
        items: [
          { id: 'item-a1', orderLineId: LINE_ID, orderLineName: 'Widget', orderLineNumber: 1, quantity: 4, metadata: null },
          { id: 'item-a2', orderLineId: LINE_ID, orderLineName: 'Widget', orderLineNumber: 1, quantity: 3, metadata: null },
        ],
      })

      await expect(
        commandRegistry.get('sales.shipments.delete')!.undo!({
          logEntry: { commandPayload: { undo: { before: snapshot } } },
          ctx: buildCtx(tx),
        } as never),
      ).rejects.toMatchObject({
        status: 409,
        body: { error: 'sales.shipments.undo_quantity_exceeded' },
      })
      expect(tx.flush).not.toHaveBeenCalled()
    })

    it('refuses delete.undo and update.undo when the order has been fully refunded or cancelled or soft-deleted', async () => {
      const refundedOrder = {
        ...buildOrder(),
        paidTotalAmount: '100',
        refundedTotalAmount: '100',
        grandTotalGrossAmount: '100',
      }
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '0', serviceId: null }
      setupWorld({ order: refundedOrder, lines: [line], shipments: [], items: [] })
      const txRefunded = buildTx()
      const snapshot = buildSnapshot()

      await expect(
        commandRegistry.get('sales.shipments.delete')!.undo!({
          logEntry: { commandPayload: { undo: { before: snapshot } } },
          ctx: buildCtx(txRefunded),
        } as never),
      ).rejects.toMatchObject({
        status: 422,
        body: { error: 'sales.shipments.create_order_refunded' },
      })
      expect(txRefunded.flush).not.toHaveBeenCalled()

      const cancelledOrder = { ...buildOrder(), status: 'cancelled' }
      setupWorld({ order: cancelledOrder, lines: [line], shipments: [], items: [] })
      const txCancelled = buildTx()

      await expect(
        commandRegistry.get('sales.shipments.update')!.undo!({
          logEntry: { commandPayload: { undo: { before: snapshot } } },
          ctx: buildCtx(txCancelled),
        } as never),
      ).rejects.toMatchObject({
        status: 409,
        body: { error: 'sales.shipments.undo_order_cancelled' },
      })
      expect(txCancelled.flush).not.toHaveBeenCalled()

      const txDeletedOrder = buildTx()
      txDeletedOrder.executeTakeFirst.mockResolvedValueOnce(undefined)
      await expect(
        commandRegistry.get('sales.shipments.delete')!.undo!({
          logEntry: { commandPayload: { undo: { before: snapshot } } },
          ctx: buildCtx(txDeletedOrder),
        } as never),
      ).rejects.toMatchObject({
        status: 404,
      })
      expect(txDeletedOrder.flush).not.toHaveBeenCalled()
    })
  })

  describe('createShipmentCommand.undo locking and deleted-order guard', () => {
    it('locks sales_orders before deleting the shipment and recomputing fulfilled quantities', async () => {
      const order = buildOrder()
      const line = { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '10', serviceId: null }
      const existing = {
        id: SHIPMENT_A_ID,
        status: 'shipped',
        order,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }
      setupWorld({ order, lines: [line], shipments: [], items: [], targetShipment: existing })
      const tx = buildTx()

      await commandRegistry.get('sales.shipments.create')!.undo!({
        logEntry: { commandPayload: { undo: { after: buildSnapshot() } } },
        ctx: buildCtx(tx),
      } as never)

      expect(tx.lockCalls).toEqual([{ table: 'sales_orders', mode: 'forNoKeyUpdate' }])
      expect(tx.executeTakeFirst.mock.invocationCallOrder[0]).toBeLessThan(tx.remove.mock.invocationCallOrder[0])
      expect(tx.remove).toHaveBeenCalledWith(existing)
      expect(tx.flush).toHaveBeenCalled()
    })

    it('rejects with 404 without mutating when the shipment exists but its parent order is soft-deleted or unlocked', async () => {
      const order = buildOrder()
      const existing = {
        id: SHIPMENT_A_ID,
        status: 'shipped',
        order,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }
      setupWorld({ order, lines: [], shipments: [], items: [], targetShipment: existing })
      const tx = buildTx()
      tx.executeTakeFirst.mockResolvedValueOnce(undefined)

      await expect(
        commandRegistry.get('sales.shipments.create')!.undo!({
          logEntry: { commandPayload: { undo: { after: buildSnapshot() } } },
          ctx: buildCtx(tx),
        } as never),
      ).rejects.toMatchObject({ status: 404 })

      expect(tx.remove).not.toHaveBeenCalled()
      expect(tx.flush).not.toHaveBeenCalled()
    })
  })
})
