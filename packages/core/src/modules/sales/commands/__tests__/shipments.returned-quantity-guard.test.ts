/** @jest-environment node */

/**
 * Regression tests for issue #14956: every path that lowers a line's shipped
 * quantity (delete, update to fewer units or a non-dispatched status, undo of a
 * creation, undo of an update) must refuse when the remaining dispatched
 * quantity would no longer cover the line's returned quantity.
 */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveDictionaryEntryValue } from '../../lib/dictionaries'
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
const CANCELED_STATUS_ENTRY_ID = '11111111-1111-4111-8111-111111111111'

type MockShipment = { id: string; status: string | null }
type MockItem = { id: string; shipment: { id: string }; orderLine: { id: string }; quantity: string }
type MockLine = { id: string; lineNumber: number; quantity: string; fulfilledQuantity: string; returnedQuantity: string; serviceId: null }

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

function buildLine(returnedQuantity: string): MockLine {
  return { id: LINE_ID, lineNumber: 1, quantity: '10', fulfilledQuantity: '10', returnedQuantity, serviceId: null }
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
      { id: 'item-a', orderLineId: LINE_ID, orderLineName: 'Widget', orderLineNumber: 1, quantity: 10, metadata: null },
    ],
    ...overrides,
  }
}

function buildTx() {
  const query = {
    select: () => query,
    where: () => query,
    forNoKeyUpdate: () => query,
    executeTakeFirst: jest.fn().mockResolvedValue({ id: ORDER_ID }),
  }
  return {
    getKysely: () => ({ selectFrom: () => query }),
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

function setupWorld(options: { lines: MockLine[]; shipments: MockShipment[]; items: MockItem[] }) {
  const order = buildOrder()
  const shipmentA = options.shipments.find((entry) => entry.id === SHIPMENT_A_ID)
  const targetShipment = shipmentA
    ? { ...shipmentA, order, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }
    : null
  ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === SalesOrder) return order
    if (entity === SalesShipment) return targetShipment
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

const shipmentAItem = (quantity: string): MockItem => ({
  id: 'item-a',
  shipment: { id: SHIPMENT_A_ID },
  orderLine: { id: LINE_ID },
  quantity,
})

const shipmentBItem = (quantity: string): MockItem => ({
  id: 'item-b',
  shipment: { id: SHIPMENT_B_ID },
  orderLine: { id: LINE_ID },
  quantity,
})

const notCoveredError = {
  status: 400,
  body: { error: 'sales.shipments.returned_quantity_not_covered' },
}

function deleteShipmentA(tx: ReturnType<typeof buildTx>) {
  return commandRegistry.get('sales.shipments.delete')!.execute(
    { id: SHIPMENT_A_ID, orderId: ORDER_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
    buildCtx(tx),
  )
}

describe('shipment returned-quantity guard (issue #14956)', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../shipments')
  })

  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockReset()
    ;(findWithDecryption as jest.Mock).mockReset()
    ;(resolveDictionaryEntryValue as jest.Mock).mockReset().mockResolvedValue(null)
  })

  describe('sales.shipments.delete', () => {
    it('refuses to delete a shipment whose units were returned and leaves it in place', async () => {
      setupWorld({
        lines: [buildLine('10')],
        shipments: [{ id: SHIPMENT_A_ID, status: 'shipped' }],
        items: [shipmentAItem('10')],
      })
      const tx = buildTx()

      await expect(deleteShipmentA(tx)).rejects.toMatchObject(notCoveredError)
      expect(tx.remove).not.toHaveBeenCalled()
      expect(tx.flush).not.toHaveBeenCalled()
    })

    it('refuses when the only other shipment covering the line is not dispatched yet', async () => {
      setupWorld({
        lines: [buildLine('5')],
        shipments: [
          { id: SHIPMENT_A_ID, status: 'shipped' },
          { id: SHIPMENT_B_ID, status: 'pending' },
        ],
        items: [shipmentAItem('5'), shipmentBItem('5')],
      })
      const tx = buildTx()

      await expect(deleteShipmentA(tx)).rejects.toMatchObject(notCoveredError)
      expect(tx.remove).not.toHaveBeenCalled()
    })

    it('deletes a shipment when the line has no returns', async () => {
      setupWorld({
        lines: [buildLine('0')],
        shipments: [{ id: SHIPMENT_A_ID, status: 'shipped' }],
        items: [shipmentAItem('10')],
      })
      const tx = buildTx()

      await expect(deleteShipmentA(tx)).resolves.toEqual({ shipmentId: SHIPMENT_A_ID })
      expect(tx.remove).toHaveBeenCalledWith(expect.objectContaining({ id: SHIPMENT_A_ID }))
    })

    it('deletes a shipment while another dispatched shipment still covers the returned units', async () => {
      setupWorld({
        lines: [buildLine('5')],
        shipments: [
          { id: SHIPMENT_A_ID, status: 'shipped' },
          { id: SHIPMENT_B_ID, status: 'delivered' },
        ],
        items: [shipmentAItem('5'), shipmentBItem('5')],
      })
      const tx = buildTx()

      await expect(deleteShipmentA(tx)).resolves.toEqual({ shipmentId: SHIPMENT_A_ID })
      expect(tx.remove).toHaveBeenCalledWith(expect.objectContaining({ id: SHIPMENT_A_ID }))
    })

    it('deletes an undispatched shipment regardless of returns recorded on the line', async () => {
      setupWorld({
        lines: [buildLine('5')],
        shipments: [
          { id: SHIPMENT_A_ID, status: 'pending' },
          { id: SHIPMENT_B_ID, status: 'shipped' },
        ],
        items: [shipmentAItem('5'), shipmentBItem('5')],
      })
      const tx = buildTx()

      await expect(deleteShipmentA(tx)).resolves.toEqual({ shipmentId: SHIPMENT_A_ID })
    })
  })

  describe('sales.shipments.update', () => {
    it('refuses to lower the shipped quantity below the returned quantity', async () => {
      setupWorld({
        lines: [buildLine('10')],
        shipments: [{ id: SHIPMENT_A_ID, status: 'shipped' }],
        items: [shipmentAItem('10')],
      })
      const tx = buildTx()

      await expect(
        commandRegistry.get('sales.shipments.update')!.execute(
          {
            id: SHIPMENT_A_ID,
            orderId: ORDER_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            items: [{ orderLineId: LINE_ID, quantity: 4 }],
          },
          buildCtx(tx),
        ),
      ).rejects.toMatchObject(notCoveredError)
      expect(tx.flush).not.toHaveBeenCalled()
    })

    it('refuses to move a returned shipment to a status that does not count as shipped', async () => {
      setupWorld({
        lines: [buildLine('10')],
        shipments: [{ id: SHIPMENT_A_ID, status: 'shipped' }],
        items: [shipmentAItem('10')],
      })
      ;(resolveDictionaryEntryValue as jest.Mock).mockImplementation(async (_em: unknown, id: string | null) =>
        id === CANCELED_STATUS_ENTRY_ID ? 'canceled' : null,
      )
      const tx = buildTx()

      await expect(
        commandRegistry.get('sales.shipments.update')!.execute(
          {
            id: SHIPMENT_A_ID,
            orderId: ORDER_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            statusEntryId: CANCELED_STATUS_ENTRY_ID,
          },
          buildCtx(tx),
        ),
      ).rejects.toMatchObject(notCoveredError)
      expect(tx.flush).not.toHaveBeenCalled()
    })

    it('allows lowering the shipped quantity while it still covers the returned quantity', async () => {
      setupWorld({
        lines: [buildLine('4')],
        shipments: [{ id: SHIPMENT_A_ID, status: 'shipped' }],
        items: [shipmentAItem('10')],
      })
      const tx = buildTx()

      await expect(
        commandRegistry.get('sales.shipments.update')!.execute(
          {
            id: SHIPMENT_A_ID,
            orderId: ORDER_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            items: [{ orderLineId: LINE_ID, quantity: 4 }],
          },
          buildCtx(tx),
        ),
      ).resolves.toEqual({ shipmentId: SHIPMENT_A_ID })
    })
  })

  describe('undo paths', () => {
    it('refuses to undo the creation of a shipment whose units were returned', async () => {
      setupWorld({
        lines: [buildLine('10')],
        shipments: [{ id: SHIPMENT_A_ID, status: 'shipped' }],
        items: [shipmentAItem('10')],
      })
      const tx = buildTx()

      await expect(
        commandRegistry.get('sales.shipments.create')!.undo!({
          logEntry: { commandPayload: { undo: { after: buildSnapshot() } } },
          ctx: buildCtx(tx),
        } as never),
      ).rejects.toMatchObject(notCoveredError)
      expect(tx.remove).not.toHaveBeenCalled()
    })

    it('refuses to undo an update when the restored quantity no longer covers the returned quantity', async () => {
      setupWorld({
        lines: [buildLine('10')],
        shipments: [{ id: SHIPMENT_A_ID, status: 'shipped' }],
        items: [shipmentAItem('10')],
      })
      const tx = buildTx()
      const before = buildSnapshot({
        items: [{ id: 'item-a', orderLineId: LINE_ID, orderLineName: 'Widget', orderLineNumber: 1, quantity: 4, metadata: null }],
      })

      await expect(
        commandRegistry.get('sales.shipments.update')!.undo!({
          logEntry: { commandPayload: { undo: { before } } },
          ctx: buildCtx(tx),
        } as never),
      ).rejects.toMatchObject(notCoveredError)
      expect(tx.flush).not.toHaveBeenCalled()
    })
  })
})
