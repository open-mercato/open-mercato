/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CrudEmitContext } from '@open-mercato/shared/lib/crud/types'
import { E } from '#generated/entities.ids.generated'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  Warehouse,
  WarehouseLocation,
} from '../../data/entities'
import {
  applyInventoryReceiveInTransaction,
  emitInventoryReceiveSideEffects,
} from '../inventory-actions'
import { inventoryLotCrudEvents } from '../shared'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'
const LOCATION_ID = '66666666-6666-4666-8666-666666666666'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const PRODUCT_ID = '77777777-7777-4777-8777-000000000001'
const EXISTING_LOT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const REF_NEW_LOT = '88888888-8888-4888-8888-000000000001'
const REF_EXISTING_NUM = '88888888-8888-4888-8888-000000000002'
const REF_EXISTING_ID = '88888888-8888-4888-8888-000000000003'
const REF_INACTIVE = '88888888-8888-4888-8888-000000000004'
const REF_REPLAY = '88888888-8888-4888-8888-000000000005'

type MarkedChange = {
  action: string
  entity: Record<string, unknown>
  identifiers: { id: string; organizationId: string | null; tenantId: string | null }
  indexer?: { entityType?: string }
  events?: { module?: string; entity?: string }
}

function createHarness(options: {
  existingLot?: { id: string; lotNumber: string } | null
  locationActive?: boolean
  existingMovement?: Record<string, unknown> | null
} = {}) {
  const lots = new Map<string, Record<string, unknown>>()
  if (options.existingLot) {
    lots.set(options.existingLot.id, {
      id: options.existingLot.id,
      organizationId: ORG,
      tenantId: TENANT,
      catalogVariantId: VARIANT_ID,
      sku: 'SKU-15157',
      lotNumber: options.existingLot.lotNumber,
      status: 'available',
      deletedAt: null,
    })
  }
  const markedChanges: MarkedChange[] = []
  const callOrder: string[] = []
  let seq = 0

  const em = {
    create: jest.fn((entity: unknown, payload: Record<string, unknown>) => ({
      id: payload.id ?? `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
      __entity: entity,
      ...payload,
    })),
    persist: jest.fn((record: Record<string, unknown>) => {
      if (record.__entity === InventoryLot && typeof record.id === 'string') {
        lots.set(record.id, record)
      }
      return em
    }),
    flush: jest.fn(async () => {
      callOrder.push('flush')
    }),
    execute: jest.fn(async (sql: string) =>
      sql.includes('wms_inventory_balances') ? [] : [{ id: VARIANT_ID, product_id: PRODUCT_ID }],
    ),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    getConnection: jest.fn(() => ({ execute: jest.fn(async () => []) })),
    getTransactionContext: jest.fn(() => undefined),
    fork: jest.fn(),
    transactional: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (cb: (trx: typeof em) => Promise<unknown>) => {
    const out = await cb(em)
    callOrder.push('tx-commit')
    return out
  })

  const dataEngine = {
    markOrmEntityChange: jest.fn((opts: MarkedChange) => {
      callOrder.push(`mark:${opts.indexer?.entityType ?? 'unknown'}:${opts.action}`)
      markedChanges.push(opts)
    }),
  }

  findOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === Warehouse) {
      return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null }
    }
    if (entity === WarehouseLocation) {
      return {
        id: LOCATION_ID,
        warehouse: { id: WAREHOUSE_ID },
        tenantId: TENANT,
        organizationId: ORG,
        isActive: options.locationActive ?? true,
        deletedAt: null,
      }
    }
    if (entity === InventoryLot) {
      if (typeof where.id === 'string') {
        return lots.get(where.id) ?? null
      }
      if (typeof where.lotNumber === 'string') {
        for (const lot of lots.values()) {
          if (lot.lotNumber === where.lotNumber && lot.catalogVariantId === where.catalogVariantId) {
            return lot
          }
        }
      }
      return null
    }
    if (entity === InventoryMovement) {
      return options.existingMovement ?? null
    }
    return null
  })
  findWithDecryption.mockResolvedValue([])

  const ctx = {
    auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return dataEngine
        if (name === 'queryEngine') {
          return {
            query: async () => ({ items: [{ id: VARIANT_ID, sku: 'SKU-15157' }] }),
          }
        }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  } as unknown as CommandRuntimeContext

  return { em, ctx, dataEngine, markedChanges, callOrder, lots }
}

describe('WMS inventory receive — lot query-index side effects (#15157)', () => {
  beforeAll(async () => {
    await import('../inventory-actions')
    await import('../asn')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  it('emits lot query-index + event side effects after transaction commit when receive creates a new lot', async () => {
    const harness = createHarness()
    const handler = commandRegistry.get('wms.inventory.receive')!

    await handler.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_ID,
        catalogVariantId: VARIANT_ID,
        lotNumber: 'BATCH-7741',
        quantity: 2,
        referenceType: 'manual',
        referenceId: REF_NEW_LOT,
        performedBy: USER_ID,
      },
      harness.ctx,
    )

    const lotMarks = harness.markedChanges.filter((m) => m.indexer?.entityType === E.wms.inventory_lot)
    expect(lotMarks).toHaveLength(1)
    expect(lotMarks[0]).toMatchObject({
      action: 'created',
      indexer: { entityType: E.wms.inventory_lot },
      events: { module: 'wms', entity: 'inventory_lot' },
      identifiers: {
        organizationId: ORG,
        tenantId: TENANT,
      },
    })
    expect(lotMarks[0].entity.lotNumber).toBe('BATCH-7741')
    expect(lotMarks[0].identifiers.id).toBe(lotMarks[0].entity.id)

    const commitIdx = harness.callOrder.indexOf('tx-commit')
    const lotMarkIdx = harness.callOrder.indexOf(`mark:${E.wms.inventory_lot}:created`)
    expect(commitIdx).toBeGreaterThanOrEqual(0)
    expect(lotMarkIdx).toBeGreaterThan(commitIdx)
  })

  it('does not emit a lot created side effect when receive reuses an existing lot by lotNumber or lotId', async () => {
    const byNumber = createHarness({ existingLot: { id: EXISTING_LOT_ID, lotNumber: 'BATCH-EXISTING' } })
    const handler = commandRegistry.get('wms.inventory.receive')!

    await handler.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_ID,
        catalogVariantId: VARIANT_ID,
        lotNumber: 'BATCH-EXISTING',
        quantity: 1,
        referenceType: 'manual',
        referenceId: REF_EXISTING_NUM,
        performedBy: USER_ID,
      },
      byNumber.ctx,
    )

    expect(byNumber.markedChanges.filter((m) => m.indexer?.entityType === E.wms.inventory_lot)).toHaveLength(0)

    const byId = createHarness({ existingLot: { id: EXISTING_LOT_ID, lotNumber: 'BATCH-EXISTING' } })
    await handler.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_ID,
        catalogVariantId: VARIANT_ID,
        lotId: EXISTING_LOT_ID,
        quantity: 1,
        referenceType: 'manual',
        referenceId: REF_EXISTING_ID,
        performedBy: USER_ID,
      },
      byId.ctx,
    )

    expect(byId.markedChanges.filter((m) => m.indexer?.entityType === E.wms.inventory_lot)).toHaveLength(0)
  })

  it('does not emit lot side effects when receive rolls back (e.g. inactive location) or replays idempotently', async () => {
    const inactive = createHarness({ locationActive: false })
    const handler = commandRegistry.get('wms.inventory.receive')!

    await expect(
      handler.execute(
        {
          tenantId: TENANT,
          organizationId: ORG,
          warehouseId: WAREHOUSE_ID,
          locationId: LOCATION_ID,
          catalogVariantId: VARIANT_ID,
          lotNumber: 'BATCH-ROLLED-BACK',
          quantity: 1,
          referenceType: 'manual',
          referenceId: REF_INACTIVE,
          performedBy: USER_ID,
        },
        inactive.ctx,
      ),
    ).rejects.toMatchObject({ status: 422 })
    expect(inactive.dataEngine.markOrmEntityChange).not.toHaveBeenCalled()

    const replay = createHarness({
      existingLot: { id: EXISTING_LOT_ID, lotNumber: 'BATCH-REPLAY' },
      existingMovement: { id: 'mov-existing', tenantId: TENANT, organizationId: ORG, lot: { id: EXISTING_LOT_ID } },
    })
    await handler.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_ID,
        catalogVariantId: VARIANT_ID,
        lotNumber: 'BATCH-REPLAY',
        quantity: 1,
        referenceType: 'manual',
        referenceId: REF_REPLAY,
        performedBy: USER_ID,
      },
      replay.ctx,
    )
    expect(replay.dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('emits lot created side effect exactly once when ASN multi-serial receipt creates a shared lot in one transaction', async () => {
    const harness = createHarness()

    const first = await applyInventoryReceiveInTransaction(harness.em as unknown as EntityManager, harness.ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      warehouseId: WAREHOUSE_ID,
      locationId: LOCATION_ID,
      catalogVariantId: VARIANT_ID,
      lotNumber: 'BATCH-ASN-MULTI',
      serialNumber: 'SN-001',
      quantity: 1,
      referenceType: 'po',
      referenceId: 'asn-attempt-1:SN-001',
      performedBy: USER_ID,
    })
    const second = await applyInventoryReceiveInTransaction(harness.em as unknown as EntityManager, harness.ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      warehouseId: WAREHOUSE_ID,
      locationId: LOCATION_ID,
      catalogVariantId: VARIANT_ID,
      lotNumber: 'BATCH-ASN-MULTI',
      serialNumber: 'SN-002',
      quantity: 1,
      referenceType: 'po',
      referenceId: 'asn-attempt-1:SN-002',
      performedBy: USER_ID,
    })

    expect(first.createdLotEntity).toBeTruthy()
    expect(second.createdLotEntity).toBeNull()
    expect(second.lotId).toBe(first.lotId)

    await emitInventoryReceiveSideEffects(harness.ctx, first)
    await emitInventoryReceiveSideEffects(harness.ctx, second)

    const lotMarks = harness.markedChanges.filter((m) => m.indexer?.entityType === E.wms.inventory_lot)
    expect(lotMarks).toHaveLength(1)
    expect(lotMarks[0].identifiers.id).toBe(first.lotId)
  })

  it('includes WMS_INVENTORY_LOT_RESOURCE in receive cacheAliases and builds the canonical lot event payload', async () => {
    type BuildLogArgs = Parameters<NonNullable<CommandHandler['buildLog']>>[0]
    type LogWithCacheAliases = { context?: { cacheAliases?: string[] } } | null | undefined

    const receiveHandler = commandRegistry.get('wms.inventory.receive')!
    const receiveLog = (await receiveHandler.buildLog?.({
      input: { tenantId: TENANT, organizationId: ORG, warehouseId: WAREHOUSE_ID, catalogVariantId: VARIANT_ID },
      result: { movementId: 'mov-1' },
      ctx: { auth: { tenantId: TENANT, orgId: ORG } } as unknown as CommandRuntimeContext,
      snapshots: {},
    } as unknown as BuildLogArgs)) as LogWithCacheAliases

    expect(receiveLog?.context?.cacheAliases).toEqual(
      expect.arrayContaining(['wms.inventoryBalance', 'wms.inventoryLot']),
    )

    const asnReceiveHandler = commandRegistry.get('wms.asns.receive-line')!
    const asnLog = (await asnReceiveHandler.buildLog?.({
      input: { tenantId: TENANT, organizationId: ORG, asnId: 'asn-1', lineId: 'line-1' },
      result: { asnId: 'asn-1', lineId: 'line-1', movementIds: ['mov-1'], putawayTaskIds: [] },
      ctx: { auth: { tenantId: TENANT, orgId: ORG } } as unknown as CommandRuntimeContext,
      snapshots: {},
    } as unknown as BuildLogArgs)) as LogWithCacheAliases

    expect(asnLog?.context?.cacheAliases).toEqual(
      expect.arrayContaining(['wms.inventoryBalance', 'wms.receivingLine', 'wms.inventoryLot']),
    )

    const emitCtx: CrudEmitContext<InventoryLot> = {
      action: 'created',
      entity: {} as InventoryLot,
      identifiers: { id: EXISTING_LOT_ID, organizationId: ORG, tenantId: TENANT },
    }
    const builtPayload = inventoryLotCrudEvents.buildPayload?.(emitCtx)
    expect(builtPayload).toEqual({
      id: EXISTING_LOT_ID,
      lotId: EXISTING_LOT_ID,
      organizationId: ORG,
      tenantId: TENANT,
    })
  })
})
