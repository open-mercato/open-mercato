/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY } from '@open-mercato/shared/lib/crud/types'
import { E } from '#generated/entities.ids.generated'
import { InventoryBalance, InventoryLot, InventoryReservation } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    emInstance: { findOne: (...args: unknown[]) => unknown },
    entity: unknown,
    filters: unknown,
    options?: unknown,
  ) => emInstance.findOne(entity, filters, options),
  findWithDecryption: (
    emInstance: { find: (...args: unknown[]) => unknown },
    entity: unknown,
    filters: unknown,
    options?: unknown,
  ) => emInstance.find(entity, filters, options),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const VARIANT_ID = '33333333-3333-4333-8333-333333333333'
const LOT_ID = '44444444-4444-4444-8444-444444444444'

type LotRecord = {
  id: string
  organizationId: string
  tenantId: string
  catalogVariantId: string
  sku: string
  lotNumber: string
  batchNumber: string | null
  manufacturedAt: Date | null
  bestBeforeAt: Date | null
  expiresAt: Date | null
  status: 'available' | 'hold' | 'quarantine' | 'expired'
  metadata: Record<string, unknown> | null
  deletedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

type IndexChange = {
  action: string
  entity: unknown
  identifiers: { id: string; organizationId: string | null; tenantId: string | null }
  indexerEntityType?: string
  hasEvents: boolean
}

function lotRecord(overrides: Partial<LotRecord> = {}): LotRecord {
  return {
    id: LOT_ID,
    organizationId: ORG,
    tenantId: TENANT,
    catalogVariantId: VARIANT_ID,
    sku: 'SKU-15157',
    lotNumber: 'BATCH-7741',
    batchNumber: null,
    manufacturedAt: null,
    bestBeforeAt: null,
    expiresAt: null,
    status: 'available',
    metadata: null,
    deletedAt: null,
    createdAt: new Date('2026-04-15T00:00:00.000Z'),
    updatedAt: new Date('2026-04-16T00:00:00.000Z'),
    ...overrides,
  }
}

function lotSnapshot(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: LOT_ID,
    organizationId: ORG,
    tenantId: TENANT,
    catalogVariantId: VARIANT_ID,
    sku: 'SKU-15157',
    lotNumber: 'BATCH-7741',
    batchNumber: null,
    manufacturedAt: null,
    bestBeforeAt: null,
    expiresAt: null,
    status: 'available' as const,
    metadata: null,
    createdAt: '2026-04-15T00:00:00.000Z',
    updatedAt: '2026-04-16T00:00:00.000Z',
    ...overrides,
  }
}

function createLotHarness(options: {
  lot?: LotRecord | null
  hasStock?: boolean
  disappearBeforeLock?: boolean
  duplicateLotNumber?: string
} = {}) {
  const records = new Map<string, LotRecord>()
  if (options.lot !== null) {
    const initial = options.lot ?? lotRecord()
    records.set(initial.id, initial)
  }
  const indexChanges: IndexChange[] = []

  const em = {
    findOne: jest.fn(async (entity: unknown, filters: Record<string, unknown>, findOptions?: { lockMode?: unknown }) => {
      if (entity === InventoryBalance) {
        return options.hasStock ? { id: 'balance-1' } : null
      }
      if (entity === InventoryReservation) {
        return null
      }
      if (entity === InventoryLot) {
        if (typeof filters.lotNumber === 'string' && typeof filters.catalogVariantId === 'string') {
          if (options.duplicateLotNumber && filters.lotNumber === options.duplicateLotNumber) {
            return { id: '99999999-9999-4999-8999-999999999998', lotNumber: filters.lotNumber }
          }
          for (const rec of records.values()) {
            if (
              rec.lotNumber === filters.lotNumber &&
              rec.catalogVariantId === filters.catalogVariantId &&
              !(filters.deletedAt === null && rec.deletedAt !== null)
            ) {
              return rec
            }
          }
          return null
        }
        if (typeof filters.id === 'string') {
          if (options.disappearBeforeLock && findOptions?.lockMode) {
            return null
          }
          const rec = records.get(filters.id) ?? null
          if (!rec) return null
          if (filters.deletedAt === null && rec.deletedAt !== null) return null
          return rec
        }
      }
      return null
    }),
    create: jest.fn((_entity: unknown, data: Partial<LotRecord>) => {
      return lotRecord({
        ...data,
        id: data.id ?? LOT_ID,
      })
    }),
    persist: jest.fn((rec: LotRecord) => {
      records.set(rec.id, rec)
      return em
    }),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }

  const dataEngine = {
    markOrmEntityChange: jest.fn((opts: {
      action: string
      entity: unknown
      identifiers: IndexChange['identifiers']
      indexer?: { entityType?: string }
      events?: unknown
    }) => {
      indexChanges.push({
        action: opts.action,
        entity: opts.entity,
        identifiers: opts.identifiers,
        indexerEntityType: opts.indexer?.entityType,
        hasEvents: Boolean(opts.events),
      })
    }),
  }

  const ctx = {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'dataEngine') return dataEngine
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        if (name === 'organizationHierarchyService') return { resolveAncestorIds: async () => [] }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  } as any

  return { em, dataEngine, ctx, records, indexChanges }
}

describe('WMS inventory lot commands — query-index side effects (#15157)', () => {
  let emitWmsEvent: jest.Mock

  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
    emitWmsEvent = (jest.requireMock('../../events') as { emitWmsEvent: jest.Mock }).emitWmsEvent
  })

  beforeEach(() => {
    emitWmsEvent.mockClear()
  })

  it('emits created query-index side effect on wms.lots.create after flush and marks domain event managed', async () => {
    const harness = createLotHarness({ lot: null })
    const callOrder: string[] = []
    harness.em.flush.mockImplementation(async () => { callOrder.push('flush') })
    harness.dataEngine.markOrmEntityChange.mockImplementation((opts: any) => {
      callOrder.push(`index:${opts.action}`)
      harness.indexChanges.push({
        action: opts.action,
        entity: opts.entity,
        identifiers: opts.identifiers,
        indexerEntityType: opts.indexer?.entityType,
        hasEvents: Boolean(opts.events),
      })
    })

    const handler = commandRegistry.get('wms.lots.create')!
    const result = await handler.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        catalogVariantId: VARIANT_ID,
        sku: 'SKU-15157',
        lotNumber: 'BATCH-7741',
        status: 'available',
      },
      harness.ctx,
    )

    expect(result).toEqual({ lotId: LOT_ID })
    expect(callOrder).toEqual(['flush', 'index:created'])
    expect(harness.indexChanges).toHaveLength(1)
    expect(harness.indexChanges[0]).toMatchObject({
      action: 'created',
      indexerEntityType: E.wms.inventory_lot,
      identifiers: { id: LOT_ID, organizationId: ORG, tenantId: TENANT },
      hasEvents: false,
    })
    expect((harness.indexChanges[0].entity as LotRecord).lotNumber).toBe('BATCH-7741')
    expect(emitWmsEvent).toHaveBeenCalledTimes(1)
    const eventPayload = emitWmsEvent.mock.calls[0][1] as Record<string, unknown>
    expect(eventPayload[CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY]).toBe(true)
    expect(Object.keys(eventPayload).sort()).toEqual(['id', 'lotId', 'organizationId', 'tenantId'])
  })

  it('does not emit query-index side effect when wms.lots.create rejects a duplicate lot number', async () => {
    const harness = createLotHarness({ lot: null, duplicateLotNumber: 'BATCH-7741' })
    const handler = commandRegistry.get('wms.lots.create')!

    await expect(
      handler.execute(
        {
          tenantId: TENANT,
          organizationId: ORG,
          catalogVariantId: VARIANT_ID,
          sku: 'SKU-15157',
          lotNumber: 'BATCH-7741',
        },
        harness.ctx,
      ),
    ).rejects.toMatchObject({ status: 409 })

    expect(harness.dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('emits updated query-index side effect on wms.lots.update after commit', async () => {
    const harness = createLotHarness()
    const callOrder: string[] = []
    harness.em.commit.mockImplementation(async () => { callOrder.push('commit') })
    harness.dataEngine.markOrmEntityChange.mockImplementation((opts: any) => {
      callOrder.push(`index:${opts.action}`)
      harness.indexChanges.push({
        action: opts.action,
        entity: opts.entity,
        identifiers: opts.identifiers,
        indexerEntityType: opts.indexer?.entityType,
        hasEvents: Boolean(opts.events),
      })
    })

    const handler = commandRegistry.get('wms.lots.update')!
    await handler.execute({ id: LOT_ID, lotNumber: 'BATCH-7742', status: 'hold' }, harness.ctx)

    expect(callOrder).toEqual(['commit', 'index:updated'])
    expect(harness.indexChanges).toHaveLength(1)
    expect(harness.indexChanges[0]).toMatchObject({
      action: 'updated',
      indexerEntityType: E.wms.inventory_lot,
      identifiers: { id: LOT_ID, organizationId: ORG, tenantId: TENANT },
      hasEvents: false,
    })
    expect((harness.indexChanges[0].entity as LotRecord).lotNumber).toBe('BATCH-7742')
  })

  it('does not emit query-index side effect when wms.lots.update fails on duplicate lot number', async () => {
    const harness = createLotHarness({ duplicateLotNumber: 'BATCH-DUP' })
    const handler = commandRegistry.get('wms.lots.update')!

    await expect(
      handler.execute({ id: LOT_ID, lotNumber: 'BATCH-DUP' }, harness.ctx),
    ).rejects.toMatchObject({ status: 409 })

    expect(harness.dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('emits deleted query-index side effect on wms.lots.delete after commit', async () => {
    const harness = createLotHarness()
    const callOrder: string[] = []
    harness.em.commit.mockImplementation(async () => { callOrder.push('commit') })
    harness.dataEngine.markOrmEntityChange.mockImplementation((opts: any) => {
      callOrder.push(`index:${opts.action}`)
      harness.indexChanges.push({
        action: opts.action,
        entity: opts.entity,
        identifiers: opts.identifiers,
        indexerEntityType: opts.indexer?.entityType,
        hasEvents: Boolean(opts.events),
      })
    })

    const handler = commandRegistry.get('wms.lots.delete')!
    await handler.execute({ id: LOT_ID }, harness.ctx)

    expect(callOrder).toEqual(['commit', 'index:deleted'])
    expect(harness.indexChanges).toHaveLength(1)
    expect(harness.indexChanges[0]).toMatchObject({
      action: 'deleted',
      indexerEntityType: E.wms.inventory_lot,
      identifiers: { id: LOT_ID, organizationId: ORG, tenantId: TENANT },
      hasEvents: false,
    })
  })

  it('does not emit query-index side effect when wms.lots.delete rejects due to stock or disappears before lock', async () => {
    const stocked = createLotHarness({ hasStock: true })
    const handler = commandRegistry.get('wms.lots.delete')!
    await expect(handler.execute({ id: LOT_ID }, stocked.ctx)).rejects.toMatchObject({
      status: 409,
      body: { code: 'lot_has_stock' },
    })
    expect(stocked.dataEngine.markOrmEntityChange).not.toHaveBeenCalled()

    const disappeared = createLotHarness({ disappearBeforeLock: true })
    await expect(handler.execute({ id: LOT_ID }, disappeared.ctx)).rejects.toMatchObject({ status: 404 })
    expect(disappeared.dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('emits deleted query-index side effect on wms.lots.create undo and skips when already deleted or missing', async () => {
    const harness = createLotHarness()
    const handler = commandRegistry.get('wms.lots.create')!
    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { after: lotSnapshot() } } } as any,
      ctx: harness.ctx,
      undoToken: 'undo-create-1',
    } as any)

    expect(harness.indexChanges).toHaveLength(1)
    expect(harness.indexChanges[0]).toMatchObject({
      action: 'deleted',
      indexerEntityType: E.wms.inventory_lot,
      identifiers: { id: LOT_ID, organizationId: ORG, tenantId: TENANT },
    })

    const alreadyDeleted = createLotHarness({ lot: lotRecord({ deletedAt: new Date() }) })
    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { after: lotSnapshot() } } } as any,
      ctx: alreadyDeleted.ctx,
      undoToken: 'undo-create-2',
    } as any)
    expect(alreadyDeleted.dataEngine.markOrmEntityChange).not.toHaveBeenCalled()

    const missing = createLotHarness({ lot: null })
    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { after: lotSnapshot() } } } as any,
      ctx: missing.ctx,
      undoToken: 'undo-create-3',
    } as any)
    expect(missing.dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('emits updated query-index side effect on wms.lots.update undo', async () => {
    const harness = createLotHarness({ lot: lotRecord({ lotNumber: 'BATCH-7742', status: 'hold' }) })
    const handler = commandRegistry.get('wms.lots.update')!

    await handler.undo!({
      input: {},
      logEntry: {
        commandPayload: {
          undo: {
            before: lotSnapshot({ lotNumber: 'BATCH-7741', status: 'available' }),
            after: lotSnapshot({ lotNumber: 'BATCH-7742', status: 'hold' }),
          },
        },
      } as any,
      ctx: harness.ctx,
      undoToken: 'undo-update-1',
    } as any)

    expect(harness.indexChanges).toHaveLength(1)
    expect(harness.indexChanges[0]).toMatchObject({
      action: 'updated',
      indexerEntityType: E.wms.inventory_lot,
      identifiers: { id: LOT_ID, organizationId: ORG, tenantId: TENANT },
    })
    expect((harness.indexChanges[0].entity as LotRecord).lotNumber).toBe('BATCH-7741')
  })

  it('emits created query-index side effect on wms.lots.delete undo for both soft-deleted and hard-deleted rows', async () => {
    const softDeleted = createLotHarness({ lot: lotRecord({ deletedAt: new Date() }) })
    const handler = commandRegistry.get('wms.lots.delete')!

    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { before: lotSnapshot() } } } as any,
      ctx: softDeleted.ctx,
      undoToken: 'undo-delete-soft',
    } as any)

    expect(softDeleted.indexChanges).toHaveLength(1)
    expect(softDeleted.indexChanges[0]).toMatchObject({
      action: 'created',
      indexerEntityType: E.wms.inventory_lot,
      identifiers: { id: LOT_ID, organizationId: ORG, tenantId: TENANT },
    })
    expect((softDeleted.indexChanges[0].entity as LotRecord).deletedAt).toBeNull()

    const hardDeleted = createLotHarness({ lot: null })
    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { before: lotSnapshot() } } } as any,
      ctx: hardDeleted.ctx,
      undoToken: 'undo-delete-hard',
    } as any)

    expect(hardDeleted.indexChanges).toHaveLength(1)
    expect(hardDeleted.indexChanges[0]).toMatchObject({
      action: 'created',
      indexerEntityType: E.wms.inventory_lot,
      identifiers: { id: LOT_ID, organizationId: ORG, tenantId: TENANT },
    })
  })
})
