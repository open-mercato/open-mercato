/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { E } from '#generated/entities.ids.generated'
import { InventoryBalance } from '../../data/entities'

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
  findOneWithDecryption: (emInstance: { findOne: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    emInstance.findOne(entity, filters),
  findWithDecryption: (emInstance: { find: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    emInstance.find(entity, filters),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CREATED_ID = '66666666-6666-4666-8666-666666666666'

type WarehouseRecord = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  code: string
  isActive: boolean
  isPrimary: boolean
  deletedAt: Date | null
  addressLine1: string | null
  city: string | null
  postalCode: string | null
  country: string | null
  timezone: string | null
  metadata: unknown
  createdAt: Date
  updatedAt: Date
}

type IndexChange = {
  action: string
  identifiers: { id: string; organizationId: string | null; tenantId: string | null }
  indexerEntityType?: string
}

function createWarehouseStore(initial: WarehouseRecord[] = []) {
  const records = new Map(initial.map((record) => [record.id, { ...record }]))

  const em = {
    findOne: jest.fn(async (entity: unknown, filters: Record<string, unknown>) => {
      if (entity === InventoryBalance) return null
      for (const record of records.values()) {
        if (filters.id && record.id !== filters.id) continue
        if (filters.deletedAt === null && record.deletedAt !== null) continue
        return record
      }
      return null
    }),
    find: jest.fn(async () => [...records.values()]),
    nativeUpdate: jest.fn(),
    create: jest.fn((_entity: unknown, data: WarehouseRecord) => {
      const record = {
        ...data,
        id: data.id ?? CREATED_ID,
        createdAt: data.createdAt ?? new Date(),
        updatedAt: data.updatedAt ?? new Date(),
        deletedAt: data.deletedAt ?? null,
      }
      records.set(record.id, record)
      return record
    }),
    persist: jest.fn((record: WarehouseRecord) => {
      records.set(record.id, record)
      return em
    }),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }

  return { em, records }
}

function createDataEngine(setCustomFields = jest.fn().mockResolvedValue(undefined)) {
  const indexChanges: IndexChange[] = []
  return {
    setCustomFields,
    indexChanges,
    markOrmEntityChange: jest.fn((opts: {
      action: string
      identifiers: IndexChange['identifiers']
      indexer?: { entityType?: string }
    }) => {
      indexChanges.push({
        action: opts.action,
        identifiers: opts.identifiers,
        indexerEntityType: opts.indexer?.entityType,
      })
    }),
    flushOrmEntityChanges: jest.fn().mockResolvedValue(undefined),
  }
}

function createCtx(
  em: ReturnType<typeof createWarehouseStore>['em'],
  dataEngine = createDataEngine(),
) {
  return {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') {
          return { fork: () => em }
        }
        if (name === 'dataEngine') {
          return dataEngine
        }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        if (name === 'organizationHierarchyService') return { resolveAncestorIds: async () => [] }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
    dataEngine,
  }
}

describe('WMS warehouse custom fields', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('indexes a warehouse create without writing custom fields', async () => {
    const store = createWarehouseStore()
    const handler = commandRegistry.get('wms.warehouses.create')!
    const dataEngine = createDataEngine()
    const ctx = createCtx(store.em, dataEngine)

    const result = await handler.execute!(
      {
        tenantId: TENANT,
        organizationId: ORG,
        name: 'Plain DC',
        code: 'PLAIN',
      },
      ctx as never,
    )

    expect(result.warehouseId).toBeTruthy()
    expect(typeof result.updatedAt).toBe('string')
    expect(result.updatedAt).toBeTruthy()
    expect(dataEngine.setCustomFields).not.toHaveBeenCalled()
    expect(dataEngine.indexChanges).toEqual([
      {
        action: 'created',
        identifiers: { id: result.warehouseId, organizationId: ORG, tenantId: TENANT },
        indexerEntityType: E.wms.warehouse,
      },
    ])
  })

  it('persists custom fields on warehouse create and update', async () => {
    const store = createWarehouseStore()
    const dataEngine = createDataEngine()
    const handler = commandRegistry.get('wms.warehouses.create')!
    const ctx = createCtx(store.em, dataEngine)

    const created = await handler.execute!(
      {
        tenantId: TENANT,
        organizationId: ORG,
        name: 'CF DC',
        code: 'CFDC',
        city: 'Gdynia',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        cf_dock_code: 'DOCK-A',
      },
      ctx as never,
    )

    expect(dataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({
      entityId: E.wms.warehouse,
      recordId: created.warehouseId,
      tenantId: TENANT,
      organizationId: ORG,
      values: expect.objectContaining({ dock_code: 'DOCK-A' }),
    }))
    expect(dataEngine.indexChanges).toEqual([
      {
        action: 'created',
        identifiers: { id: created.warehouseId, organizationId: ORG, tenantId: TENANT },
        indexerEntityType: E.wms.warehouse,
      },
    ])
    expect(dataEngine.setCustomFields.mock.invocationCallOrder[0])
      .toBeLessThan(dataEngine.markOrmEntityChange.mock.invocationCallOrder[0])

    dataEngine.setCustomFields.mockClear()
    dataEngine.markOrmEntityChange.mockClear()
    dataEngine.indexChanges.length = 0
    const updateHandler = commandRegistry.get('wms.warehouses.update')!
    await updateHandler.execute!(
      {
        id: created.warehouseId,
        tenantId: TENANT,
        organizationId: ORG,
        cf_dock_code: 'DOCK-B',
      },
      ctx as never,
    )

    expect(dataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({
      entityId: E.wms.warehouse,
      recordId: created.warehouseId,
      values: expect.objectContaining({ dock_code: 'DOCK-B' }),
    }))
    expect(dataEngine.indexChanges).toEqual([
      {
        action: 'updated',
        identifiers: { id: created.warehouseId, organizationId: ORG, tenantId: TENANT },
        indexerEntityType: E.wms.warehouse,
      },
    ])
    expect(dataEngine.setCustomFields.mock.invocationCallOrder[0])
      .toBeLessThan(dataEngine.markOrmEntityChange.mock.invocationCallOrder[0])
  })

  it('clears custom fields when undoing warehouse create', async () => {
    const store = createWarehouseStore()
    const dataEngine = createDataEngine()
    const handler = commandRegistry.get('wms.warehouses.create')!
    const ctx = createCtx(store.em, dataEngine)

    const created = await handler.execute!(
      {
        tenantId: TENANT,
        organizationId: ORG,
        name: 'Undo CF DC',
        code: 'UNDOCF',
        cf_dock_code: 'DOCK-A',
      },
      ctx as never,
    )
    const record = store.records.get(created.warehouseId)!
    dataEngine.setCustomFields.mockClear()
    dataEngine.markOrmEntityChange.mockClear()
    dataEngine.indexChanges.length = 0

    await handler.undo!({
      input: {},
      logEntry: {
        commandPayload: {
          undo: {
            after: {
              id: record.id,
              organizationId: record.organizationId,
              tenantId: record.tenantId,
              name: record.name,
              code: record.code,
              isActive: record.isActive,
              isPrimary: record.isPrimary,
              addressLine1: record.addressLine1,
              city: record.city,
              postalCode: record.postalCode,
              country: record.country,
              timezone: record.timezone,
              metadata: record.metadata,
              createdAt: record.createdAt.toISOString(),
              updatedAt: record.updatedAt.toISOString(),
              custom: { dock_code: 'DOCK-A' },
            },
          },
        },
      },
      ctx,
      undoToken: 'undo-create-cf',
    } as never)

    expect(record.deletedAt).toBeInstanceOf(Date)
    expect(dataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({
      entityId: E.wms.warehouse,
      recordId: created.warehouseId,
      values: expect.objectContaining({ dock_code: null }),
    }))
    expect(dataEngine.indexChanges).toEqual([
      {
        action: 'deleted',
        identifiers: { id: created.warehouseId, organizationId: ORG, tenantId: TENANT },
        indexerEntityType: E.wms.warehouse,
      },
    ])
  })

  it('restores previous custom fields when undoing warehouse update', async () => {
    const store = createWarehouseStore()
    const dataEngine = createDataEngine()
    const createHandler = commandRegistry.get('wms.warehouses.create')!
    const updateHandler = commandRegistry.get('wms.warehouses.update')!
    const ctx = createCtx(store.em, dataEngine)

    const created = await createHandler.execute!(
      {
        tenantId: TENANT,
        organizationId: ORG,
        name: 'Undo Update CF DC',
        code: 'UNDOUPD',
        cf_dock_code: 'DOCK-A',
      },
      ctx as never,
    )
    await updateHandler.execute!(
      {
        id: created.warehouseId,
        tenantId: TENANT,
        organizationId: ORG,
        cf_dock_code: 'DOCK-B',
      },
      ctx as never,
    )
    const record = store.records.get(created.warehouseId)!
    const snapshot = {
      id: record.id,
      organizationId: record.organizationId,
      tenantId: record.tenantId,
      name: record.name,
      code: record.code,
      isActive: record.isActive,
      isPrimary: record.isPrimary,
      addressLine1: record.addressLine1,
      city: record.city,
      postalCode: record.postalCode,
      country: record.country,
      timezone: record.timezone,
      metadata: record.metadata,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    }
    dataEngine.setCustomFields.mockClear()
    dataEngine.markOrmEntityChange.mockClear()
    dataEngine.indexChanges.length = 0

    await updateHandler.undo!({
      input: {},
      logEntry: {
        commandPayload: {
          undo: {
            before: { ...snapshot, custom: { dock_code: 'DOCK-A' } },
            after: { ...snapshot, custom: { dock_code: 'DOCK-B' } },
          },
        },
      },
      ctx,
      undoToken: 'undo-update-cf',
    } as never)

    expect(dataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({
      entityId: E.wms.warehouse,
      recordId: created.warehouseId,
      values: expect.objectContaining({ dock_code: 'DOCK-A' }),
    }))
    expect(dataEngine.indexChanges).toEqual([
      {
        action: 'updated',
        identifiers: { id: created.warehouseId, organizationId: ORG, tenantId: TENANT },
        indexerEntityType: E.wms.warehouse,
      },
    ])
  })

  it('delete tombs the warehouse query index with the warehouse indexer', async () => {
    const store = createWarehouseStore()
    const dataEngine = createDataEngine()
    const createHandler = commandRegistry.get('wms.warehouses.create')!
    const deleteHandler = commandRegistry.get('wms.warehouses.delete')!
    const ctx = createCtx(store.em, dataEngine)

    const created = await createHandler.execute!(
      {
        tenantId: TENANT,
        organizationId: ORG,
        name: 'Delete Index DC',
        code: 'DELIDX',
        cf_dock_code: 'DOCK-A',
      },
      ctx as never,
    )
    dataEngine.indexChanges.length = 0

    await deleteHandler.execute!(
      { id: created.warehouseId },
      ctx as never,
    )

    expect(dataEngine.indexChanges).toEqual([
      {
        action: 'deleted',
        identifiers: { id: created.warehouseId, organizationId: ORG, tenantId: TENANT },
        indexerEntityType: E.wms.warehouse,
      },
    ])
  })

  it('reindexes the warehouse when undoing delete', async () => {
    const store = createWarehouseStore()
    const dataEngine = createDataEngine()
    const createHandler = commandRegistry.get('wms.warehouses.create')!
    const deleteHandler = commandRegistry.get('wms.warehouses.delete')!
    const ctx = createCtx(store.em, dataEngine)

    const created = await createHandler.execute!(
      {
        tenantId: TENANT,
        organizationId: ORG,
        name: 'Undo Delete Index DC',
        code: 'UNDODEL',
        cf_dock_code: 'DOCK-A',
      },
      ctx as never,
    )
    await deleteHandler.execute!({ id: created.warehouseId }, ctx as never)
    const record = store.records.get(created.warehouseId)!
    dataEngine.markOrmEntityChange.mockClear()
    dataEngine.indexChanges.length = 0

    await deleteHandler.undo!({
      input: {},
      logEntry: {
        commandPayload: {
          undo: {
            before: {
              id: record.id,
              organizationId: record.organizationId,
              tenantId: record.tenantId,
              name: record.name,
              code: record.code,
              isActive: record.isActive,
              isPrimary: record.isPrimary,
              addressLine1: record.addressLine1,
              city: record.city,
              postalCode: record.postalCode,
              country: record.country,
              timezone: record.timezone,
              metadata: record.metadata,
              createdAt: record.createdAt.toISOString(),
              updatedAt: record.updatedAt.toISOString(),
              custom: { dock_code: 'DOCK-A' },
            },
          },
        },
      },
      ctx,
      undoToken: 'undo-delete-index',
    } as never)

    expect(dataEngine.indexChanges).toEqual([
      {
        action: 'created',
        identifiers: { id: created.warehouseId, organizationId: ORG, tenantId: TENANT },
        indexerEntityType: E.wms.warehouse,
      },
    ])
  })
})
