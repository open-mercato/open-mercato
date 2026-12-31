/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { E } from '#generated/entities.ids.generated'
import { InventoryBalance, Warehouse, WarehouseLocation } from '../../data/entities'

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
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const LOCATION_ID = '44444444-4444-4444-8444-444444444444'

type LocationRecord = {
  id: string
  organizationId: string
  tenantId: string
  warehouse: { id: string }
  parent: LocationRecord | null
  code: string
  type: 'zone' | 'aisle' | 'rack' | 'bin' | 'slot' | 'dock' | 'staging'
  isActive: boolean
  capacityUnits: string | null
  capacityWeight: string | null
  constraints: unknown
  metadata: unknown
  deletedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

type IndexChange = {
  action: string
  entity: unknown
  identifiers: { id: string; organizationId: string | null; tenantId: string | null }
  indexerEntityType?: string
}

function locationRecord(overrides: Partial<LocationRecord> = {}): LocationRecord {
  return {
    id: LOCATION_ID,
    organizationId: ORG,
    tenantId: TENANT,
    warehouse: { id: WAREHOUSE_ID },
    parent: null,
    code: 'SHELF-5577',
    type: 'bin',
    isActive: true,
    capacityUnits: null,
    capacityWeight: null,
    constraints: null,
    metadata: null,
    deletedAt: null,
    createdAt: new Date('2026-04-15T00:00:00.000Z'),
    updatedAt: new Date('2026-04-16T00:00:00.000Z'),
    ...overrides,
  }
}

function locationSnapshot(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: LOCATION_ID,
    organizationId: ORG,
    tenantId: TENANT,
    warehouseId: WAREHOUSE_ID,
    parentId: null,
    code: 'SHELF-5577',
    type: 'bin' as const,
    isActive: true,
    capacityUnits: null,
    capacityWeight: null,
    constraints: null,
    metadata: null,
    createdAt: '2026-04-15T00:00:00.000Z',
    updatedAt: '2026-04-16T00:00:00.000Z',
    ...overrides,
  }
}

function createLocationHarness(options: {
  location?: LocationRecord | null
  hasStock?: boolean
  disappearBeforeLock?: boolean
  duplicateCode?: string
} = {}) {
  const records = new Map<string, LocationRecord>()
  if (options.location !== null) {
    const initial = options.location ?? locationRecord()
    records.set(initial.id, initial)
  }
  const indexChanges: IndexChange[] = []

  const em = {
    findOne: jest.fn(async (entity: unknown, filters: Record<string, unknown>, findOptions?: { lockMode?: unknown }) => {
      if (entity === InventoryBalance) {
        return options.hasStock ? { id: 'balance-1' } : null
      }
      if (entity === Warehouse) {
        if (filters.id === WAREHOUSE_ID) {
          return { id: WAREHOUSE_ID, organizationId: ORG, tenantId: TENANT, deletedAt: null }
        }
        return null
      }
      if (entity === WarehouseLocation) {
        if (typeof filters.code === 'string' && typeof filters.warehouse === 'string') {
          if (options.duplicateCode && filters.code === options.duplicateCode) {
            return { id: '99999999-9999-4999-8999-999999999998', code: filters.code }
          }
          for (const rec of records.values()) {
            if (rec.code === filters.code && rec.warehouse.id === filters.warehouse && !(filters.deletedAt === null && rec.deletedAt !== null)) {
              return rec
            }
          }
          return null
        }
        if (typeof filters.parent === 'string') {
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
    find: jest.fn(async () => []),
    create: jest.fn((_entity: unknown, data: Partial<LocationRecord>) => {
      const rec = locationRecord({
        ...data,
        id: data.id ?? LOCATION_ID,
      })
      return rec
    }),
    persist: jest.fn((rec: LocationRecord) => {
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
    }) => {
      indexChanges.push({
        action: opts.action,
        entity: opts.entity,
        identifiers: opts.identifiers,
        indexerEntityType: opts.indexer?.entityType,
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
  }

  return { em, ctx, dataEngine, records, indexChanges }
}

describe('WMS location commands — CRUD query-index side effects (#15000)', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('create emits a created query-index side effect for wms:warehouse_location after commit', async () => {
    const handler = commandRegistry.get('wms.locations.create')!
    const harness = createLocationHarness({ location: null })

    const result = await handler.execute(
      {
        organizationId: ORG,
        tenantId: TENANT,
        warehouseId: WAREHOUSE_ID,
        code: 'SHELF-5577',
        type: 'bin',
      } as never,
      harness.ctx as never,
    )

    expect(result).toEqual({ locationId: LOCATION_ID })
    expect(harness.indexChanges).toHaveLength(1)
    expect(harness.indexChanges[0]).toMatchObject({
      action: 'created',
      identifiers: { id: LOCATION_ID, organizationId: ORG, tenantId: TENANT },
      indexerEntityType: E.wms.warehouse_location,
    })
    expect(harness.em.commit.mock.invocationCallOrder[0])
      .toBeLessThan(harness.dataEngine.markOrmEntityChange.mock.invocationCallOrder[0])
  })

  it('update emits an updated query-index side effect for wms:warehouse_location after commit', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const harness = createLocationHarness()

    await handler.execute(
      { id: LOCATION_ID, code: 'SHELF-9988' } as never,
      harness.ctx as never,
    )

    expect(harness.indexChanges).toHaveLength(1)
    expect(harness.indexChanges[0]).toMatchObject({
      action: 'updated',
      identifiers: { id: LOCATION_ID, organizationId: ORG, tenantId: TENANT },
      indexerEntityType: E.wms.warehouse_location,
    })
    expect(harness.em.commit.mock.invocationCallOrder[0])
      .toBeLessThan(harness.dataEngine.markOrmEntityChange.mock.invocationCallOrder[0])
  })

  it('delete emits a deleted query-index side effect for wms:warehouse_location after commit', async () => {
    const handler = commandRegistry.get('wms.locations.delete')!
    const harness = createLocationHarness()

    await handler.execute({ id: LOCATION_ID } as never, harness.ctx as never)

    expect(harness.indexChanges).toHaveLength(1)
    expect(harness.indexChanges[0]).toMatchObject({
      action: 'deleted',
      identifiers: { id: LOCATION_ID, organizationId: ORG, tenantId: TENANT },
      indexerEntityType: E.wms.warehouse_location,
    })
    expect(harness.em.commit.mock.invocationCallOrder[0])
      .toBeLessThan(harness.dataEngine.markOrmEntityChange.mock.invocationCallOrder[0])
  })

  it('delete does not emit an index side effect when archiving is rejected due to stock', async () => {
    const handler = commandRegistry.get('wms.locations.delete')!
    const harness = createLocationHarness({ hasStock: true })

    await expect(
      handler.execute({ id: LOCATION_ID } as never, harness.ctx as never),
    ).rejects.toMatchObject({ status: 409, body: { code: 'location_has_stock' } })

    expect(harness.indexChanges).toEqual([])
  })

  it('delete does not emit an index side effect when the location disappears before lock', async () => {
    const handler = commandRegistry.get('wms.locations.delete')!
    const harness = createLocationHarness({ disappearBeforeLock: true })

    await expect(
      handler.execute({ id: LOCATION_ID } as never, harness.ctx as never),
    ).resolves.toEqual({ locationId: LOCATION_ID })

    expect(harness.indexChanges).toEqual([])
  })

  it('update does not emit an index side effect when rejected due to duplicate code', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const harness = createLocationHarness({ duplicateCode: 'DUP-01' })

    await expect(
      handler.execute({ id: LOCATION_ID, code: 'DUP-01' } as never, harness.ctx as never),
    ).rejects.toMatchObject({ status: 409 })

    expect(harness.indexChanges).toEqual([])
  })

  it('undo of create emits a deleted query-index side effect after commit', async () => {
    const handler = commandRegistry.get('wms.locations.create')!
    const harness = createLocationHarness()

    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { after: locationSnapshot() } } } as never,
      ctx: harness.ctx as never,
      undoToken: 'undo-loc-create',
    } as never)

    expect(harness.indexChanges).toHaveLength(1)
    expect(harness.indexChanges[0]).toMatchObject({
      action: 'deleted',
      identifiers: { id: LOCATION_ID, organizationId: ORG, tenantId: TENANT },
      indexerEntityType: E.wms.warehouse_location,
    })
    expect(harness.em.commit.mock.invocationCallOrder[0])
      .toBeLessThan(harness.dataEngine.markOrmEntityChange.mock.invocationCallOrder[0])
  })

  it('undo of create does not emit a side effect when the record is already soft-deleted or missing', async () => {
    const handler = commandRegistry.get('wms.locations.create')!

    const alreadyDeletedAt = new Date('2026-04-20T00:00:00.000Z')
    const alreadyDeletedHarness = createLocationHarness({
      location: locationRecord({ deletedAt: alreadyDeletedAt }),
    })
    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { after: locationSnapshot() } } } as never,
      ctx: alreadyDeletedHarness.ctx as never,
      undoToken: 'undo-loc-create-already-deleted',
    } as never)
    expect(alreadyDeletedHarness.records.get(LOCATION_ID)?.deletedAt).toBe(alreadyDeletedAt)
    expect(alreadyDeletedHarness.indexChanges).toEqual([])

    const missingHarness = createLocationHarness({ location: null })
    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { after: locationSnapshot() } } } as never,
      ctx: missingHarness.ctx as never,
      undoToken: 'undo-loc-create-missing',
    } as never)
    expect(missingHarness.indexChanges).toEqual([])
  })

  it('undo of update emits an updated query-index side effect after commit', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const harness = createLocationHarness({ location: locationRecord({ code: 'SHELF-9988' }) })

    await handler.undo!({
      input: {},
      logEntry: {
        commandPayload: {
          undo: {
            before: locationSnapshot({ code: 'SHELF-5577' }),
            after: locationSnapshot({ code: 'SHELF-9988' }),
          },
        },
      } as never,
      ctx: harness.ctx as never,
      undoToken: 'undo-loc-update',
    } as never)

    expect(harness.records.get(LOCATION_ID)?.code).toBe('SHELF-5577')
    expect(harness.indexChanges).toHaveLength(1)
    expect(harness.indexChanges[0]).toMatchObject({
      action: 'updated',
      identifiers: { id: LOCATION_ID, organizationId: ORG, tenantId: TENANT },
      indexerEntityType: E.wms.warehouse_location,
    })
    expect(harness.em.commit.mock.invocationCallOrder[0])
      .toBeLessThan(harness.dataEngine.markOrmEntityChange.mock.invocationCallOrder[0])
  })

  it('undo of delete emits a created query-index side effect after commit for both soft-deleted and hard-deleted records', async () => {
    const handler = commandRegistry.get('wms.locations.delete')!

    const softDeletedHarness = createLocationHarness({
      location: locationRecord({ deletedAt: new Date('2026-04-20T00:00:00.000Z') }),
    })
    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { before: locationSnapshot() } } } as never,
      ctx: softDeletedHarness.ctx as never,
      undoToken: 'undo-loc-delete-soft',
    } as never)

    expect(softDeletedHarness.records.get(LOCATION_ID)?.deletedAt).toBeNull()
    expect(softDeletedHarness.indexChanges).toHaveLength(1)
    expect(softDeletedHarness.indexChanges[0]).toMatchObject({
      action: 'created',
      identifiers: { id: LOCATION_ID, organizationId: ORG, tenantId: TENANT },
      indexerEntityType: E.wms.warehouse_location,
    })
    expect(softDeletedHarness.em.commit.mock.invocationCallOrder[0])
      .toBeLessThan(softDeletedHarness.dataEngine.markOrmEntityChange.mock.invocationCallOrder[0])

    const hardDeletedHarness = createLocationHarness({ location: null })
    await handler.undo!({
      input: {},
      logEntry: { commandPayload: { undo: { before: locationSnapshot() } } } as never,
      ctx: hardDeletedHarness.ctx as never,
      undoToken: 'undo-loc-delete-hard',
    } as never)

    expect(hardDeletedHarness.records.get(LOCATION_ID)?.code).toBe('SHELF-5577')
    expect(hardDeletedHarness.indexChanges).toHaveLength(1)
    expect(hardDeletedHarness.indexChanges[0]).toMatchObject({
      action: 'created',
      identifiers: { id: LOCATION_ID, organizationId: ORG, tenantId: TENANT },
      indexerEntityType: E.wms.warehouse_location,
    })
    expect(hardDeletedHarness.em.commit.mock.invocationCallOrder[0])
      .toBeLessThan(hardDeletedHarness.dataEngine.markOrmEntityChange.mock.invocationCallOrder[0])
  })
})
