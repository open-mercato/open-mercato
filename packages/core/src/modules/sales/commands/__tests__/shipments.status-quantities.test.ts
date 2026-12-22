/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { SalesOrder, SalesOrderLine, SalesShipment, SalesShipmentItem } from '../../data/entities'
import { resolveDictionaryEntryValue } from '../../lib/dictionaries'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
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
const SHIPMENT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const OTHER_SHIPMENT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const STATUS_SHIPPED_ID = '11111111-1111-4111-8111-111111111111'
const STATUS_PENDING_ID = '33333333-3333-4333-8333-333333333333'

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

function buildTx() {
  const lockQuery = {
    select: () => lockQuery,
    where: () => lockQuery,
    forNoKeyUpdate: () => lockQuery,
    executeTakeFirst: jest.fn().mockResolvedValue({ id: ORDER_ID }),
  }
  return {
    getKysely: () => ({ selectFrom: () => lockQuery }),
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

function buildCtx(tx: ReturnType<typeof buildTx>) {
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
  order: ReturnType<typeof buildOrder>
  line: { id: string; quantity: string; fulfilledQuantity: string }
  shipments: MockShipment[]
  items: MockItem[]
  targetShipment?: MockShipment
}) {
  const mockedFindOne = findOneWithDecryption as jest.Mock
  const mockedFind = findWithDecryption as jest.Mock
  mockedFindOne.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === SalesOrder) return options.order
    if (entity === SalesShipment) return options.targetShipment ?? null
    return null
  })
  mockedFind.mockImplementation(async (_em: unknown, entity: unknown, filter: Record<string, unknown>) => {
    if (entity === SalesOrderLine) return [options.line]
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

describe('sales.shipments status-aware quantity guards and fulfilledQuantity (issue #3530)', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../shipments')
  })

  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockReset()
    ;(findWithDecryption as jest.Mock).mockReset()
    ;(resolveDictionaryEntryValue as jest.Mock).mockReset()
  })

  it.each(['canceled', 'cancelled'])(
    'allows creating a replacement shipment for full qty when the prior shipment is %s and keeps fulfilledQuantity at 0',
    async (status) => {
      const order = buildOrder()
      const line = { id: LINE_ID, quantity: '10', fulfilledQuantity: '10' }
      setupWorld({
        order,
        line,
        shipments: [{ id: SHIPMENT_ID, status }],
        items: [{ id: 'item-1', shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '10' }],
      })
      ;(resolveDictionaryEntryValue as jest.Mock).mockResolvedValue('pending')
      const tx = buildTx()
      const result = await commandRegistry.get('sales.shipments.create')!.execute(
        {
          orderId: ORDER_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          statusEntryId: STATUS_PENDING_ID,
          items: [{ orderLineId: LINE_ID, quantity: 10 }],
        },
        buildCtx(tx),
      )

      expect(result).toMatchObject({ shipmentId: expect.any(String) })
      // The existing canceled shipment is excluded, and the new pending shipment is not yet dispatched.
      expect(line.fulfilledQuantity).toBe('0')
    },
  )

  it.each(['pending', 'packed'])(
    'still rejects creating a second shipment when remaining qty is reserved by a %s shipment',
    async (status) => {
      const order = buildOrder()
      const line = { id: LINE_ID, quantity: '10', fulfilledQuantity: '0' }
      setupWorld({
        order,
        line,
        shipments: [{ id: SHIPMENT_ID, status }],
        items: [{ id: 'item-1', shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '10' }],
      })
      ;(resolveDictionaryEntryValue as jest.Mock).mockResolvedValue('shipped')
      const tx = buildTx()

      await expect(
        commandRegistry.get('sales.shipments.create')!.execute(
          {
            orderId: ORDER_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            statusEntryId: STATUS_SHIPPED_ID,
            items: [{ orderLineId: LINE_ID, quantity: 1 }],
          },
          buildCtx(tx),
        ),
      ).rejects.toMatchObject({ status: 400 })
      expect(tx.flush).not.toHaveBeenCalled()
    },
  )

  it('recomputes fulfilledQuantity from dispatched shipments only, excluding canceled, pending, and packed', async () => {
    const order = buildOrder()
    const line = { id: LINE_ID, quantity: '20', fulfilledQuantity: '0' }
    setupWorld({
      order,
      line,
      shipments: [
        { id: 's-canceled', status: 'canceled' },
        { id: 's-pending', status: 'pending' },
        { id: 's-packed', status: 'packed' },
        { id: SHIPMENT_ID, status: 'shipped' },
        { id: 's-transit', status: 'in_transit' },
        { id: 's-delivered', status: 'delivered' },
        { id: 's-returned', status: 'returned' },
      ],
      items: [
        { id: 'i1', shipment: { id: 's-canceled' }, orderLine: { id: LINE_ID }, quantity: '5' },
        { id: 'i2', shipment: { id: 's-pending' }, orderLine: { id: LINE_ID }, quantity: '2' },
        { id: 'i3', shipment: { id: 's-packed' }, orderLine: { id: LINE_ID }, quantity: '3' },
        { id: 'i4', shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '2' },
        { id: 'i5', shipment: { id: 's-transit' }, orderLine: { id: LINE_ID }, quantity: '1' },
        { id: 'i6', shipment: { id: 's-delivered' }, orderLine: { id: LINE_ID }, quantity: '2' },
        { id: 'i7', shipment: { id: 's-returned' }, orderLine: { id: LINE_ID }, quantity: '1' },
      ],
    })
    ;(resolveDictionaryEntryValue as jest.Mock).mockResolvedValue('shipped')
    const tx = buildTx()
    const targetShipment = {
      id: SHIPMENT_ID,
      status: 'shipped',
      order,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === SalesShipment) return targetShipment
      if (entity === SalesOrder) return order
      return null
    })

    await commandRegistry.get('sales.shipments.update')!.execute(
      {
        id: SHIPMENT_ID,
        orderId: ORDER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        statusEntryId: STATUS_SHIPPED_ID,
      },
      buildCtx(tx),
    )

    // 2 (shipped) + 1 (in_transit) + 2 (delivered) + 1 (returned) = 6
    expect(line.fulfilledQuantity).toBe('6')
  })

  it('rejects a status-only update reactivating a canceled shipment when remaining quantity is already taken', async () => {
    const order = buildOrder()
    const line = { id: LINE_ID, quantity: '10', fulfilledQuantity: '10' }
    const canceledShipment = {
      id: SHIPMENT_ID,
      status: 'canceled',
      order,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }
    setupWorld({
      order,
      line,
      targetShipment: canceledShipment,
      shipments: [
        canceledShipment,
        { id: OTHER_SHIPMENT_ID, status: 'shipped' },
      ],
      items: [
        { id: 'i-canceled', shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '4' },
        { id: 'i-shipped', shipment: { id: OTHER_SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '10' },
      ],
    })
    ;(resolveDictionaryEntryValue as jest.Mock).mockResolvedValue('shipped')
    const tx = buildTx()

    let caught: unknown
    try {
      await commandRegistry.get('sales.shipments.update')!.execute(
        {
          id: SHIPMENT_ID,
          orderId: ORDER_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          statusEntryId: STATUS_SHIPPED_ID,
        },
        buildCtx(tx),
      )
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(CrudHttpError)
    expect((caught as CrudHttpError).status).toBe(400)
    expect(canceledShipment.status).toBe('canceled')
    expect(tx.flush).not.toHaveBeenCalled()
  })

  it('allows reactivating a canceled shipment when remaining quantity is still available', async () => {
    const order = buildOrder()
    const line = { id: LINE_ID, quantity: '10', fulfilledQuantity: '0' }
    const canceledShipment = {
      id: SHIPMENT_ID,
      status: 'canceled',
      order,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }
    setupWorld({
      order,
      line,
      targetShipment: canceledShipment,
      shipments: [canceledShipment],
      items: [
        { id: 'i-canceled', shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '4' },
      ],
    })
    ;(resolveDictionaryEntryValue as jest.Mock).mockResolvedValue('shipped')
    const tx = buildTx()

    const result = await commandRegistry.get('sales.shipments.update')!.execute(
      {
        id: SHIPMENT_ID,
        orderId: ORDER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        statusEntryId: STATUS_SHIPPED_ID,
      },
      buildCtx(tx),
    )

    expect(result).toEqual({ shipmentId: SHIPMENT_ID })
    expect(canceledShipment.status).toBe('shipped')
  })

  it('allows editing notes and echoing items on a canceled shipment even when its released qty is already re-shipped', async () => {
    const order = buildOrder()
    const line = { id: LINE_ID, quantity: '10', fulfilledQuantity: '10' }
    const canceledShipment = {
      id: SHIPMENT_ID,
      status: 'canceled',
      order,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }
    setupWorld({
      order,
      line,
      targetShipment: canceledShipment,
      shipments: [
        canceledShipment,
        { id: OTHER_SHIPMENT_ID, status: 'shipped' },
      ],
      items: [
        { id: 'i-canceled', shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '10' },
        { id: 'i-shipped', shipment: { id: OTHER_SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '10' },
      ],
    })
    const tx = buildTx()

    const result = await commandRegistry.get('sales.shipments.update')!.execute(
      {
        id: SHIPMENT_ID,
        orderId: ORDER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        notes: 'Canceled due to damaged carton',
        items: [{ orderLineId: LINE_ID, quantity: 10 }],
      },
      buildCtx(tx),
    )

    expect(result).toEqual({ shipmentId: SHIPMENT_ID })
    expect(line.fulfilledQuantity).toBe('10')
  })

  it('rejects editing a canceled shipment to an active status with items exceeding remaining qty', async () => {
    const order = buildOrder()
    const line = { id: LINE_ID, quantity: '10', fulfilledQuantity: '10' }
    const canceledShipment = {
      id: SHIPMENT_ID,
      status: 'canceled',
      order,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }
    setupWorld({
      order,
      line,
      targetShipment: canceledShipment,
      shipments: [
        canceledShipment,
        { id: OTHER_SHIPMENT_ID, status: 'shipped' },
      ],
      items: [
        { id: 'i-canceled', shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '4' },
        { id: 'i-shipped', shipment: { id: OTHER_SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '10' },
      ],
    })
    ;(resolveDictionaryEntryValue as jest.Mock).mockResolvedValue('shipped')
    const tx = buildTx()

    await expect(
      commandRegistry.get('sales.shipments.update')!.execute(
        {
          id: SHIPMENT_ID,
          orderId: ORDER_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          statusEntryId: STATUS_SHIPPED_ID,
          items: [{ orderLineId: LINE_ID, quantity: 4 }],
        },
        buildCtx(tx),
      ),
    ).rejects.toMatchObject({ status: 400 })
    expect(tx.flush).not.toHaveBeenCalled()
  })
})
