/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesOrder, SalesOrderLine, SalesShipment, SalesShipmentItem } from '../../data/entities'
import { resolveDictionaryEntryValue } from '../../lib/dictionaries'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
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
const PACKING_TASK_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const OTHER_TASK_ID = '99999999-9999-4999-8999-999999999999'
const STATUS_ENTRY_ID = '11111111-1111-4111-8111-111111111111'
const ORDER_VERSION = '2026-12-04T00:00:00.000Z'
const SHIPMENT_VERSION = '2026-12-04T01:00:00.000Z'
const resolveStatusMock = resolveDictionaryEntryValue as jest.Mock

const findOneMock = findOneWithDecryption as jest.Mock
const findMock = findWithDecryption as jest.Mock

type MockEm = {
  getKysely: () => { selectFrom: () => LockQuery }
  create: jest.Mock
  persist: jest.Mock
  remove: jest.Mock
  flush: jest.Mock
  getReference: jest.Mock
}

type LockQuery = {
  select: () => LockQuery
  where: () => LockQuery
  forNoKeyUpdate: () => LockQuery
  executeTakeFirst: () => Promise<{ id: string }>
}

function buildMockEm(): MockEm {
  const query: LockQuery = {
    select: () => query,
    where: () => query,
    forNoKeyUpdate: () => query,
    executeTakeFirst: async () => ({ id: ORDER_ID }),
  }
  return {
    getKysely: () => ({ selectFrom: () => query }),
    create: jest.fn().mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    getReference: jest.fn().mockImplementation((_entity: unknown, id: unknown) => ({ id })),
  }
}

function buildCtx(tx: MockEm, auth: CommandRuntimeContext['auth']): CommandRuntimeContext {
  const em = {
    ...buildMockEm(),
    transactional: jest.fn(async (callback: (trx: MockEm) => Promise<unknown>) => callback(tx)),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  return {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        throw new Error(`unexpected resolve: ${name}`)
      }),
    },
    auth,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    organizationScope: null,
  } as unknown as CommandRuntimeContext
}

const order = {
  id: ORDER_ID,
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  deletedAt: null,
  currencyCode: 'USD',
  updatedAt: new Date(ORDER_VERSION),
  paidTotalAmount: '0',
  refundedTotalAmount: '0',
  grandTotalGrossAmount: '100',
}

const productLine = { id: LINE_ID, lineNumber: 1, quantity: '5', fulfilledQuantity: '0', serviceId: null }

describe('packing shipment commands', () => {
  beforeAll(async () => {
    commandRegistry.clear()
    await import('../shipments')
  })

  beforeEach(() => {
    findOneMock.mockReset().mockResolvedValue(null)
    findMock.mockReset().mockResolvedValue([])
  })

  it('does not write wmsPackingTaskId from a public create or metadata update', async () => {
    const created = buildMockEm()
    findOneMock.mockImplementation(async (_em: unknown, entity: unknown) => (entity === SalesOrder ? order : null))
    findMock.mockImplementation(async (_em: unknown, entity: unknown) => (entity?.name === 'SalesOrderLine' || entity === productLine.constructor ? [productLine] : []))
    findMock.mockResolvedValueOnce([productLine]).mockResolvedValue([])

    await commandRegistry.get('sales.shipments.create')!.execute(
      {
        orderId: ORDER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        wmsPackingTaskId: PACKING_TASK_ID,
        items: [{ orderLineId: LINE_ID, quantity: 2 }],
      },
      buildCtx(created, { sub: 'user', tenantId: TENANT_ID, orgId: ORG_ID }),
    )

    const shipmentInsert = created.create.mock.calls.find((call) => call[1]?.order === order)
    expect(shipmentInsert?.[1].wmsPackingTaskId).toBeUndefined()

    const packingTaskId = PACKING_TASK_ID
    const shipment = {
      id: SHIPMENT_ID,
      order,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      wmsPackingTaskId: packingTaskId,
      metadata: { note: 'before' },
      updatedAt: new Date(SHIPMENT_VERSION),
      deletedAt: null,
    }
    const updated = buildMockEm()
    findOneMock.mockResolvedValue(shipment)
    await commandRegistry.get('sales.shipments.update')!.execute(
      {
        id: SHIPMENT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        metadata: { wmsPackingTaskId: OTHER_TASK_ID, note: 'edited' },
      },
      buildCtx(updated, { sub: 'user', tenantId: TENANT_ID, orgId: ORG_ID }),
    )
    expect(shipment.wmsPackingTaskId).toBe(packingTaskId)
    expect(shipment.metadata).toMatchObject({ note: 'edited' })
  })

  it('returns the existing shipment for a packing task without inserting another', async () => {
    const existing = {
      id: SHIPMENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      wmsPackingTaskId: PACKING_TASK_ID,
      deletedAt: null,
    }
    const tx = buildMockEm()
    findOneMock.mockImplementation(async (_em: unknown, entity: unknown, where: { wmsPackingTaskId?: string }) => {
      if (entity === SalesShipment && where?.wmsPackingTaskId === PACKING_TASK_ID) return existing
      return null
    })

    const result = await commandRegistry.get('sales.shipments.create-for-packing')!.execute(
      {
        orderId: ORDER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        packingTaskId: PACKING_TASK_ID,
        expectedUpdatedAt: ORDER_VERSION,
        items: [{ orderLineId: LINE_ID, quantity: '2' }],
      },
      buildCtx(tx, null),
    )

    expect(result).toEqual({ shipmentId: SHIPMENT_ID })
    expect(tx.create).not.toHaveBeenCalled()
    expect(tx.flush).not.toHaveBeenCalled()
  })

  it('sets wmsPackingTaskId on the shipment it inserts', async () => {
    const tx = buildMockEm()
    findOneMock.mockImplementation(async (_em: unknown, entity: unknown, where: { wmsPackingTaskId?: string }) => {
      if (where?.wmsPackingTaskId) return null
      if (entity === SalesOrder) return order
      return null
    })
    findMock.mockResolvedValueOnce([productLine]).mockResolvedValue([])

    const result = await commandRegistry.get('sales.shipments.create-for-packing')!.execute(
      {
        orderId: ORDER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        packingTaskId: PACKING_TASK_ID,
        expectedUpdatedAt: ORDER_VERSION,
        items: [{ orderLineId: LINE_ID, quantity: '2.5' }],
      },
      buildCtx(tx, null),
    )

    expect(result.shipmentId).toEqual(expect.any(String))
    expect(tx.create).toHaveBeenCalledWith(
      SalesShipment,
      expect.objectContaining({ wmsPackingTaskId: PACKING_TASK_ID, order }),
    )
  })

  it('claims a matching version and leaves an already-owned shipment unchanged', async () => {
    const claim = commandRegistry.get('sales.shipments.claim-for-packing')!
    const open = {
      id: SHIPMENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      wmsPackingTaskId: null as string | null,
      updatedAt: new Date(SHIPMENT_VERSION),
      metadata: { note: 'hand' },
      deletedAt: null,
    }
    findOneMock.mockResolvedValue(open)
    const tx = buildMockEm()
    await claim.execute(
      {
        shipmentId: SHIPMENT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        packingTaskId: PACKING_TASK_ID,
        expectedUpdatedAt: SHIPMENT_VERSION,
      },
      buildCtx(tx, null),
    )
    expect(open.wmsPackingTaskId).toBe(PACKING_TASK_ID)
    expect(open.metadata).toEqual({ note: 'hand' })

    const owned = {
      ...open,
      wmsPackingTaskId: PACKING_TASK_ID,
      updatedAt: new Date('2026-12-03T00:00:00.000Z'),
    }
    findOneMock.mockResolvedValue(owned)
    const replay = buildMockEm()
    await claim.execute(
      {
        shipmentId: SHIPMENT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        packingTaskId: PACKING_TASK_ID,
        expectedUpdatedAt: SHIPMENT_VERSION,
      },
      buildCtx(replay, null),
    )
    expect(replay.flush).not.toHaveBeenCalled()
    expect(owned.wmsPackingTaskId).toBe(PACKING_TASK_ID)
  })

  it('rejects a stale claim, a shipment owned by another task, and a missing shipment', async () => {
    const claim = commandRegistry.get('sales.shipments.claim-for-packing')!
    const open = {
      id: SHIPMENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      wmsPackingTaskId: null as string | null,
      updatedAt: new Date('2026-12-04T03:00:00.000Z'),
      deletedAt: null,
    }
    findOneMock.mockResolvedValue(open)
    await expect(
      claim.execute(
        {
          shipmentId: SHIPMENT_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          packingTaskId: PACKING_TASK_ID,
          expectedUpdatedAt: SHIPMENT_VERSION,
        },
        buildCtx(buildMockEm(), null),
      ),
    ).rejects.toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(open.wmsPackingTaskId).toBeNull()

    open.wmsPackingTaskId = OTHER_TASK_ID
    await expect(
      claim.execute(
        {
          shipmentId: SHIPMENT_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          packingTaskId: PACKING_TASK_ID,
          expectedUpdatedAt: SHIPMENT_VERSION,
        },
        buildCtx(buildMockEm(), null),
      ),
    ).rejects.toMatchObject({ status: 409, body: { error: 'shipment_already_linked' } })
    expect(open.wmsPackingTaskId).toBe(OTHER_TASK_ID)

    findOneMock.mockResolvedValue(null)
    await expect(
      claim.execute(
        {
          shipmentId: SHIPMENT_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          packingTaskId: PACKING_TASK_ID,
          expectedUpdatedAt: SHIPMENT_VERSION,
        },
        buildCtx(buildMockEm(), null),
      ),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('rejects an authenticated caller for the packing commands', async () => {
    await expect(
      commandRegistry.get('sales.shipments.create-for-packing')!.execute(
        {
          orderId: ORDER_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          packingTaskId: PACKING_TASK_ID,
          expectedUpdatedAt: ORDER_VERSION,
          items: [{ orderLineId: LINE_ID, quantity: 1 }],
        },
        buildCtx(buildMockEm(), { sub: 'user', tenantId: TENANT_ID, orgId: ORG_ID }),
      ),
    ).rejects.toMatchObject({ status: 403, body: { error: 'sales.shipments.system_only' } })
  })

  it.each(['created for packing', 'claimed by hand'])(
    'rejects delete of a shipment %s',
    async () => {
      const line = { ...productLine, fulfilledQuantity: '2' }
      const shipment = {
        id: SHIPMENT_ID,
        order,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        wmsPackingTaskId: PACKING_TASK_ID,
        deletedAt: null,
      }
      findOneMock.mockResolvedValue(shipment)
      const tx = { ...buildMockEm(), remove: jest.fn() }

      await expect(
        commandRegistry.get('sales.shipments.delete')!.execute(
          {
            id: SHIPMENT_ID,
            orderId: ORDER_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
          },
          buildCtx(tx, { sub: 'user', tenantId: TENANT_ID, orgId: ORG_ID }),
        ),
      ).rejects.toMatchObject({ status: 409, body: { error: 'shipment_claimed' } })

      expect(shipment.wmsPackingTaskId).toBe(PACKING_TASK_ID)
      expect(line.fulfilledQuantity).toBe('2')
      expect(tx.remove).not.toHaveBeenCalled()
      expect(tx.flush).not.toHaveBeenCalled()
      expect(findOneMock).toHaveBeenCalledWith(
        expect.anything(),
        SalesShipment,
        { id: SHIPMENT_ID },
        expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE }),
        expect.anything(),
      )
    },
  )

  it.each(['created for packing', 'claimed by hand'])(
    'rejects an item quantity change on a shipment %s and writes nothing',
    async () => {
      const loaded = {
        id: SHIPMENT_ID,
        order,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        wmsPackingTaskId: null as string | null,
        notesText: 'before',
        metadata: { note: 'before' },
        deletedAt: null,
      }
      const locked = { ...loaded, wmsPackingTaskId: PACKING_TASK_ID }
      findOneMock.mockImplementation((_em: unknown, entity: unknown, _where: unknown, options?: { lockMode?: unknown }) => {
        if (entity !== SalesShipment) return null
        return options?.lockMode ? locked : loaded
      })
      findMock.mockImplementation(async (_em: unknown, entity: unknown) => {
        if (entity === SalesShipmentItem) {
          return [{ orderLine: { id: LINE_ID }, quantity: '2' }]
        }
        return []
      })
      const tx = buildMockEm()

      await expect(
        commandRegistry.get('sales.shipments.update')!.execute(
          {
            id: SHIPMENT_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            notes: 'after',
            metadata: { note: 'after' },
            items: [{ orderLineId: LINE_ID, quantity: 4 }],
          },
          buildCtx(tx, { sub: 'user', tenantId: TENANT_ID, orgId: ORG_ID }),
        ),
      ).rejects.toMatchObject({ status: 409, body: { error: 'shipment_claimed' } })

      expect(loaded.notesText).toBe('before')
      expect(loaded.metadata).toEqual({ note: 'before' })
      expect(loaded.wmsPackingTaskId).toBeNull()
      expect(productLine.fulfilledQuantity).toBe('0')
      expect(tx.flush).not.toHaveBeenCalled()
      expect(tx.create).not.toHaveBeenCalled()
      expect(findOneMock).toHaveBeenCalledWith(
        expect.anything(),
        SalesShipment,
        { id: SHIPMENT_ID },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        expect.anything(),
      )
    },
  )

  it('saves notes, tracking, and status when the submitted line and quantity match', async () => {
    const shipment = {
      id: SHIPMENT_ID,
      order,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      wmsPackingTaskId: PACKING_TASK_ID,
      notesText: 'before',
      metadata: { note: 'before' },
      trackingNumbers: null as string[] | null,
      statusEntryId: null as string | null,
      status: null as string | null,
      updatedAt: new Date(SHIPMENT_VERSION),
      deletedAt: null,
    }
    findOneMock.mockImplementation((_em: unknown, entity: unknown) => (entity === SalesShipment ? shipment : null))
    findMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === SalesShipmentItem) return [{ orderLine: { id: LINE_ID }, quantity: '2.00', metadata: { lot: 'a' } }]
      if (entity === SalesOrderLine) return [{ ...productLine, quantity: '5', fulfilledQuantity: '2' }]
      if (entity === SalesShipment) return [shipment]
      return []
    })
    resolveStatusMock.mockResolvedValueOnce('ready')
    const tx = buildMockEm()

    await commandRegistry.get('sales.shipments.update')!.execute(
      {
        id: SHIPMENT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        notes: 'packed',
        trackingNumbers: ['TRACK-1'],
        statusEntryId: STATUS_ENTRY_ID,
        metadata: { note: 'edited' },
        items: [{ orderLineId: LINE_ID, quantity: 2, metadata: { lot: 'b' } }],
      },
      buildCtx(tx, { sub: 'user', tenantId: TENANT_ID, orgId: ORG_ID }),
    )

    expect(shipment.wmsPackingTaskId).toBe(PACKING_TASK_ID)
    expect(shipment.notesText).toBe('packed')
    expect(shipment.trackingNumbers).toEqual(['TRACK-1'])
    expect(shipment.statusEntryId).toBe(STATUS_ENTRY_ID)
    expect(shipment.status).toBe('ready')
    expect(shipment.metadata).toMatchObject({ note: 'edited' })
    expect(findOneMock.mock.calls.some((call) => call[3]?.lockMode)).toBe(false)
    expect(tx.create).toHaveBeenCalledWith(
      SalesShipmentItem,
      expect.objectContaining({ quantity: '2', metadata: { lot: 'b' } }),
    )
  })
})
