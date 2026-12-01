import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { TenantScope } from '@open-mercato/core/modules/data_sync/lib/adapter'
import {
  clearMissingShopifyInventoryLevel,
  type InventoryReconciliationCandidate,
  importShopifyInventoryItem,
  importShopifyLocation,
  inventoryReferenceId,
  parseInventoryCursor,
  STOCK_LOCATION_CODE,
  warehouseCodeForShopifyLocation,
  WAREHOUSE_ENTITY,
  WAREHOUSE_LOCATION_ENTITY,
  type InventoryCommands,
  type InventoryMapping,
  type InventoryRecordLookup,
} from '../lib/inventory'
import type { ShopifyInventoryItemNode, ShopifyLocationNode } from '../lib/types'

const scope: TenantScope = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
}
const ctx = { selectedOrganizationId: scope.organizationId } as CommandRuntimeContext
const performedBy = '33333333-3333-4333-8333-333333333333'
const runId = '77777777-7777-4777-8777-777777777777'
const warehouseId = '44444444-4444-4444-8444-444444444444'
const locationId = '55555555-5555-4555-8555-555555555555'
const variantId = '66666666-6666-4666-8666-666666666666'

const location: ShopifyLocationNode = {
  id: 'gid://shopify/Location/9001',
  name: 'QA Shopify Warehouse',
  isActive: true,
}

function mappingStore(seed: Record<string, string> = {}): InventoryMapping & { rows: Map<string, string> } {
  const rows = new Map(Object.entries(seed))
  const key = (entityType: string, externalId: string) => `${entityType}:${externalId}`
  return {
    rows,
    lookupLocalId: async (_integrationId, entityType, externalId) => rows.get(key(entityType, externalId)) ?? null,
    storeExternalIdMapping: async (_integrationId, entityType, localId, externalId) => {
      rows.set(key(entityType, externalId), localId)
    },
  }
}

function records(found: { warehouseId?: string | null; locationId?: string | null } = {}): InventoryRecordLookup & { warehouseLookups: number; locationLookups: number } {
  return {
    warehouseLookups: 0,
    locationLookups: 0,
    findWarehouseIdByCode: async () => found.warehouseId ?? null,
    findStockLocationId: async () => found.locationId ?? null,
  }
}

function commands(handler: InventoryCommands['execute']): { bus: InventoryCommands; calls: Array<{ id: string; input: Record<string, unknown> }> } {
  const calls: Array<{ id: string; input: Record<string, unknown> }> = []
  return {
    calls,
    bus: {
      execute: async (id, options) => {
        calls.push({ id, input: options.input })
        return handler(id, options)
      },
    },
  }
}

describe('shopify inventory helpers', () => {
  it('builds a stable warehouse code and reference id', () => {
    expect(warehouseCodeForShopifyLocation('QA Shopify Warehouse', location.id)).toBe('qa-shopify-warehouse-9001')
    const first = inventoryReferenceId(location.id, 'gid://shopify/InventoryItem/1', runId, 12)
    expect(first).toBe(inventoryReferenceId(location.id, 'gid://shopify/InventoryItem/1', runId, 12))
    expect(first).not.toBe(inventoryReferenceId(location.id, 'gid://shopify/InventoryItem/1', runId, 10))
    expect(first).not.toBe(inventoryReferenceId(location.id, 'gid://shopify/InventoryItem/1', `${runId}-next`, 12))
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it('keeps the inventory cursor phase', () => {
    expect(parseInventoryCursor(null)).toEqual({ phase: 'loc', after: null })
    expect(parseInventoryCursor('loc:page-2')).toEqual({ phase: 'loc', after: 'page-2' })
    expect(parseInventoryCursor('item:')).toEqual({ phase: 'item', after: null })
    expect(parseInventoryCursor('item:page-9')).toEqual({ phase: 'item', after: 'page-9' })
  })
})

describe('importShopifyLocation', () => {
  it('creates a warehouse and STOCK bin, then skips the mapped location', async () => {
    const mapping = mappingStore()
    const { bus, calls } = commands(async (id) => ({
      result: id === 'wms.warehouses.create' ? { warehouseId } : { locationId },
    }))
    const created = await importShopifyLocation({ location, scope, ctx, mapping, commandBus: bus, records: records() })
    expect(created).toMatchObject({ action: 'create', data: { warehouseId, locationId } })
    expect(calls[0]?.input).toMatchObject({
      name: location.name,
      code: 'qa-shopify-warehouse-9001',
      isPrimary: false,
      metadata: { source: 'sync_shopify', shopifyLocationGid: location.id },
      isActive: true,
    })
    expect(calls[1]?.input).toMatchObject({ warehouseId, code: STOCK_LOCATION_CODE, type: 'bin', metadata: { source: 'sync_shopify', shopifyLocationGid: location.id } })
    expect(mapping.rows.get(`${WAREHOUSE_ENTITY}:${location.id}`)).toBe(warehouseId)
    expect(mapping.rows.get(`${WAREHOUSE_LOCATION_ENTITY}:${location.id}`)).toBe(locationId)

    const again = await importShopifyLocation({ location, scope, ctx, mapping, commandBus: bus, records: records() })
    expect(again).toMatchObject({ action: 'skip', data: { reason: 'already_imported' } })
    expect(calls).toHaveLength(2)
  })

  it('reattaches a warehouse and STOCK bin that already exist when the mapping is missing', async () => {
    const mapping = mappingStore()
    const { bus, calls } = commands(async () => {
      throw new CrudHttpError(409, { error: 'Warehouse code already exists in this organization.' })
    })
    let warehouseLookups = 0
    const found = records()
    found.findWarehouseIdByCode = async () => {
      warehouseLookups += 1
      return warehouseLookups === 1 ? null : warehouseId
    }
    found.findStockLocationId = async () => locationId
    const recovered = await importShopifyLocation({ location, scope, ctx, mapping, commandBus: bus, records: found })
    expect(recovered).toMatchObject({ action: 'update', data: { warehouseId, locationId } })
    expect(calls.map((call) => call.id)).toEqual(['wms.warehouses.create'])
    expect(mapping.rows.get(`${WAREHOUSE_ENTITY}:${location.id}`)).toBe(warehouseId)
    expect(mapping.rows.get(`${WAREHOUSE_LOCATION_ENTITY}:${location.id}`)).toBe(locationId)
  })

  it('reattaches an existing STOCK bin after the warehouse mapping is already stored', async () => {
    const mapping = mappingStore({ [`${WAREHOUSE_ENTITY}:${location.id}`]: warehouseId })
    const { bus, calls } = commands(async () => {
      throw new CrudHttpError(409, { error: 'Location code already exists in this warehouse.' })
    })
    let locationLookups = 0
    const found = records()
    found.findStockLocationId = async (warehouse) => {
      expect(warehouse).toBe(warehouseId)
      locationLookups += 1
      return locationLookups === 1 ? null : locationId
    }
    const recovered = await importShopifyLocation({ location, scope, ctx, mapping, commandBus: bus, records: found })
    expect(recovered).toMatchObject({ action: 'update', data: { warehouseId, locationId } })
    expect(calls.map((call) => call.id)).toEqual(['wms.locations.create'])
    expect(mapping.rows.get(`${WAREHOUSE_LOCATION_ENTITY}:${location.id}`)).toBe(locationId)
  })
})

describe('importShopifyInventoryItem', () => {
  const item: ShopifyInventoryItemNode = {
    id: 'gid://shopify/InventoryItem/1',
    variantId: 'gid://shopify/ProductVariant/1',
    levels: [{
      id: 'gid://shopify/InventoryLevel/1',
      locationId: location.id,
      onHand: 12,
    }],
  }

  function seededMapping(): ReturnType<typeof mappingStore> {
    return mappingStore({
      [`catalog_product_variant:${item.variantId}`]: variantId,
      [`${WAREHOUSE_ENTITY}:${location.id}`]: warehouseId,
      [`${WAREHOUSE_LOCATION_ENTITY}:${location.id}`]: locationId,
    })
  }

  it('skips a variant that was never imported', async () => {
    const mapping = mappingStore()
    const { bus, calls } = commands(async () => ({ result: {} }))
    const items = await importShopifyInventoryItem({
      item,
      scope,
      ctx,
      mapping,
      commandBus: bus,
      performedBy,
      runId,
    })
    expect(items).toEqual([{
      externalId: item.id,
      action: 'skip',
      data: { reason: 'variant_not_imported' },
    }])
    expect(calls).toEqual([])
  })

  it('sets on-hand through cycle count and skips an unchanged quantity', async () => {
    const mapping = seededMapping()
    const { bus, calls } = commands(async () => ({ result: { adjustmentDelta: '12', movementId: 'move-1' } }))
    const changed = await importShopifyInventoryItem({
      item,
      scope,
      ctx,
      mapping,
      commandBus: bus,
      performedBy,
      runId,
    })
    expect(changed[0]).toMatchObject({ action: 'update', data: { countedQuantity: 12, catalogVariantId: variantId } })
    expect(calls[0]).toMatchObject({
      id: 'wms.inventory.cycleCount',
      input: {
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        countedQuantity: 12,
        autoAdjust: true,
        performedBy,
        referenceId: inventoryReferenceId(location.id, item.id, runId, 12),
      },
    })

    calls.length = 0
    const unchangedBus = commands(async () => ({ result: { adjustmentDelta: '0', movementId: null } }))
    const unchanged = await importShopifyInventoryItem({
      item,
      scope,
      ctx,
      mapping,
      commandBus: unchangedBus.bus,
      performedBy,
      runId,
    })
    expect(unchanged[0]).toMatchObject({ action: 'skip', data: { reason: 'unchanged' } })
  })

  it('stops between inventory levels and returns the write already committed', async () => {
    const controller = new AbortController()
    const mapping = seededMapping()
    const { bus, calls } = commands(async () => {
      controller.abort()
      return { result: { adjustmentDelta: '12' } }
    })
    const items = await importShopifyInventoryItem({
      item: { ...item, levels: [...item.levels, { ...item.levels[0]!, id: 'later-level' }] },
      scope, ctx, mapping, commandBus: bus, performedBy, runId, signal: controller.signal,
    })
    expect(calls).toHaveLength(1)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ action: 'update', data: { countedQuantity: 12 } })
  })

  it('fails the level when reserved stock blocks the new on-hand quantity', async () => {
    const mapping = seededMapping()
    const { bus } = commands(async () => {
      throw new CrudHttpError(409, { error: 'insufficient_stock' })
    })
    const items = await importShopifyInventoryItem({
      item,
      scope,
      ctx,
      mapping,
      commandBus: bus,
      performedBy,
      runId,
    })
    expect(items[0]).toMatchObject({
      action: 'failed',
      data: { errorCode: 'sync_shopify.insufficient_stock' },
    })
  })

  it('fails the item when a mapping lookup rejects and continues past a location lookup failure', async () => {
    const variantLookup = mappingStore()
    variantLookup.lookupLocalId = async () => {
      throw new Error('mapping down')
    }
    const { bus, calls } = commands(async () => ({ result: {} }))
    await expect(importShopifyInventoryItem({
      item,
      scope,
      ctx,
      mapping: variantLookup,
      commandBus: bus,
      performedBy,
      runId,
    })).resolves.toMatchObject([{
      externalId: item.id,
      action: 'failed',
      data: { errorCode: 'sync_shopify.item_failed' },
    }])
    expect(calls).toEqual([])

    const locationLookup = seededMapping()
    locationLookup.lookupLocalId = async (_integrationId, entityType, externalId) => {
      if (entityType === WAREHOUSE_ENTITY) throw new Error('warehouse mapping down')
      return locationLookup.rows.get(`${entityType}:${externalId}`) ?? null
    }
    const level = await importShopifyInventoryItem({
      item,
      scope,
      ctx,
      mapping: locationLookup,
      commandBus: bus,
      performedBy,
      runId,
    })
    expect(level[0]).toMatchObject({
      externalId: item.levels[0]?.id,
      action: 'failed',
      data: { errorCode: 'sync_shopify.item_failed' },
    })
  })
})


describe('missing Shopify inventory levels', () => {
  const candidate: InventoryReconciliationCandidate = {
    shopifyInventoryItemId: 'gid://shopify/InventoryItem/1',
    shopifyLocationGid: location.id,
    warehouseId,
    locationId,
    catalogVariantId: variantId,
  }
  const mapping = () => mappingStore({
    [`${WAREHOUSE_ENTITY}:${location.id}`]: warehouseId,
    [`${WAREHOUSE_LOCATION_ENTITY}:${location.id}`]: locationId,
  })

  it('clears only the previously owned bucket through the guarded cycle-count command', async () => {
    const { bus, calls } = commands(async () => ({ result: { adjustmentDelta: '-12' } }))
    const cleared = await clearMissingShopifyInventoryLevel({
      candidate, scope, ctx, mapping: mapping(), commandBus: bus, performedBy, runId,
      isOwnedBucket: async () => true,
    })
    expect(cleared).toMatchObject({ action: 'update', data: { countedQuantity: 0 } })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ id: 'wms.inventory.cycleCount', input: {
      tenantId: scope.tenantId, organizationId: scope.organizationId,
      warehouseId, locationId, catalogVariantId: variantId, countedQuantity: 0,
      metadata: { source: 'sync_shopify', shopifyInventoryItemId: candidate.shopifyInventoryItemId, shopifyLocationGid: location.id },
    } })
  })

  it.each([false, true])('leaves an unmanaged or remapped bucket untouched (remapped=%s)', async (remapped) => {
    const { bus, calls } = commands(async () => ({ result: {} }))
    const mapped = mapping()
    if (remapped) mapped.rows.set(`${WAREHOUSE_ENTITY}:${location.id}`, 'another-warehouse')
    const result = await clearMissingShopifyInventoryLevel({
      candidate, scope, ctx, mapping: mapped, commandBus: bus, performedBy, runId,
      isOwnedBucket: async () => remapped,
    })
    expect(result).toMatchObject({ action: 'skip', data: { reason: 'inventory_bucket_not_owned' } })
    expect(calls).toEqual([])
  })

  it('preserves reserved and allocated stock when zero is refused', async () => {
    const { bus } = commands(async () => { throw new CrudHttpError(409, { error: 'insufficient_stock' }) })
    const result = await clearMissingShopifyInventoryLevel({
      candidate, scope, ctx, mapping: mapping(), commandBus: bus, performedBy, runId,
      isOwnedBucket: async () => true,
    })
    expect(result).toMatchObject({ action: 'failed', data: { errorCode: 'sync_shopify.insufficient_stock' } })
  })
})
