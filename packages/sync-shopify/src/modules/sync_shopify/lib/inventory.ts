import { createHash } from 'node:crypto'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { ImportItem, TenantScope } from '@open-mercato/core/modules/data_sync/lib/adapter'
import { SHOPIFY_INTEGRATION_ID, type ShopifyInventoryItemNode, type ShopifyInventoryLevelNode, type ShopifyLocationNode } from './types'
import { shopifyNumericId } from './map'

export const SHOPIFY_SYNC_ACTOR_ID = '018f6b4a-7c21-4a10-8c3e-9d2b1a0e4f77'
export const STOCK_LOCATION_CODE = 'STOCK'
export const WAREHOUSE_ENTITY = 'wms_warehouse'
export const WAREHOUSE_LOCATION_ENTITY = 'wms_warehouse_location'
const VARIANT_ENTITY = 'catalog_product_variant'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type InventoryCursorPhase = 'loc' | 'item'

export type InventoryCursor = {
  phase: InventoryCursorPhase
  after: string | null
}

export type InventoryMapping = {
  lookupLocalId(integrationId: string, entityType: string, externalId: string, scope: TenantScope): Promise<string | null>
  storeExternalIdMapping(
    integrationId: string,
    entityType: string,
    localId: string,
    externalId: string,
    scope: TenantScope,
  ): Promise<unknown>
}

export type InventoryCommands = {
  execute(
    id: string,
    options: { input: Record<string, unknown>; ctx: CommandRuntimeContext },
  ): Promise<{ result: unknown }>
}

export type InventoryReconciliationCandidate = {
  shopifyInventoryItemId: string
  shopifyLocationGid: string
  warehouseId: string
  locationId: string
  catalogVariantId: string
}

export type InventoryRecordLookup = {
  findWarehouseIdByCode(code: string, scope: TenantScope, locationGid: string): Promise<string | null>
  findStockLocationId(warehouseId: string, scope: TenantScope, locationGid: string): Promise<string | null>
}

export function ownsShopifyLocation(metadata: unknown, locationGid: string): boolean {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false
  const record = metadata as Record<string, unknown>
  return record.source === SHOPIFY_INTEGRATION_ID && record.shopifyLocationGid === locationGid
}

export function isUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

export function warehouseCodeForShopifyLocation(name: string, gid: string): string {
  const suffix = (shopifyNumericId(gid).replace(/\W/g, '') || 'location').slice(-12)
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, Math.max(1, 79 - suffix.length)) || 'shopify'
  return `${slug}-${suffix}`.slice(0, 80)
}

export function inventoryReferenceId(
  locationGid: string,
  inventoryItemGid: string,
  runId: string,
  countedQuantity: number,
): string {
  const hash = createHash('sha256')
    .update(`sync_shopify:${runId}:${locationGid}:${inventoryItemGid}:${countedQuantity}`)
    .digest()
  const bytes = Buffer.from(hash.subarray(0, 16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function parseInventoryCursor(cursor: string | null | undefined): InventoryCursor {
  if (!cursor) return { phase: 'loc', after: null }
  if (cursor.startsWith('item:')) return { phase: 'item', after: cursor.slice(5) || null }
  if (cursor.startsWith('loc:')) return { phase: 'loc', after: cursor.slice(4) || null }
  return { phase: 'loc', after: null }
}

export function formatInventoryCursor(phase: InventoryCursorPhase, endCursor: string | null): string {
  return `${phase}:${endCursor ?? ''}`
}

function readResultId(result: unknown, key: string): string | null {
  if (!result || typeof result !== 'object') return null
  const value = (result as Record<string, unknown>)[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function adjustmentDelta(result: unknown): number | null {
  if (!result || typeof result !== 'object') return null
  const value = (result as Record<string, unknown>).adjustmentDelta
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function failedItem(externalId: string, error: unknown, errorCode = 'sync_shopify.item_failed'): ImportItem {
  const errorMessage = error instanceof Error ? error.message : 'Shopify import failed'
  return {
    externalId,
    action: 'failed',
    data: { errorMessage, errorCode },
  }
}

function isInsufficientStock(error: unknown): boolean {
  return isCrudHttpError(error) && error.status === 409 && error.body.error === 'insufficient_stock'
}

function isConflict(error: unknown): boolean {
  return isCrudHttpError(error) && error.status === 409
}

async function resolveWarehouseId(input: {
  location: ShopifyLocationNode
  scope: TenantScope
  ctx: CommandRuntimeContext
  mapping: InventoryMapping
  commandBus: InventoryCommands
  records: InventoryRecordLookup
  mappedWarehouseId: string | null
}): Promise<{ warehouseId: string; created: boolean }> {
  const { location, scope, ctx, mapping, commandBus, records, mappedWarehouseId } = input
  if (mappedWarehouseId) return { warehouseId: mappedWarehouseId, created: false }
  const code = warehouseCodeForShopifyLocation(location.name, location.id)
  const remember = async (warehouseId: string) => {
    await mapping.storeExternalIdMapping(SHOPIFY_INTEGRATION_ID, WAREHOUSE_ENTITY, warehouseId, location.id, scope)
  }
  const existingId = await records.findWarehouseIdByCode(code, scope, location.id)
  if (existingId) {
    await remember(existingId)
    return { warehouseId: existingId, created: false }
  }
  try {
    const { result } = await commandBus.execute('wms.warehouses.create', {
      input: {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: location.name,
        code,
        isActive: location.isActive,
        isPrimary: false,
        metadata: { source: SHOPIFY_INTEGRATION_ID, shopifyLocationGid: location.id },
      },
      ctx,
    })
    const warehouseId = readResultId(result, 'warehouseId')
    if (!warehouseId) throw new CrudHttpError(500, { error: 'warehouse_create_failed' })
    await remember(warehouseId)
    return { warehouseId, created: true }
  } catch (error) {
    if (!isConflict(error)) throw error
    const recoveredId = await records.findWarehouseIdByCode(code, scope, location.id)
    if (!recoveredId) throw error
    await remember(recoveredId)
    return { warehouseId: recoveredId, created: false }
  }
}

async function resolveStockLocationId(input: {
  location: ShopifyLocationNode
  scope: TenantScope
  ctx: CommandRuntimeContext
  mapping: InventoryMapping
  commandBus: InventoryCommands
  records: InventoryRecordLookup
  warehouseId: string
  mappedLocationId: string | null
}): Promise<string> {
  const { location, scope, ctx, mapping, commandBus, records, warehouseId, mappedLocationId } = input
  if (mappedLocationId) return mappedLocationId
  const remember = async (locationId: string) => {
    await mapping.storeExternalIdMapping(SHOPIFY_INTEGRATION_ID, WAREHOUSE_LOCATION_ENTITY, locationId, location.id, scope)
  }
  const existingId = await records.findStockLocationId(warehouseId, scope, location.id)
  if (existingId) {
    await remember(existingId)
    return existingId
  }
  try {
    const { result } = await commandBus.execute('wms.locations.create', {
      input: {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: STOCK_LOCATION_CODE,
        type: 'bin',
        metadata: { source: SHOPIFY_INTEGRATION_ID, shopifyLocationGid: location.id },
        isActive: location.isActive,
      },
      ctx,
    })
    const locationId = readResultId(result, 'locationId')
    if (!locationId) throw new CrudHttpError(500, { error: 'location_create_failed' })
    await remember(locationId)
    return locationId
  } catch (error) {
    if (!isConflict(error)) throw error
    const recoveredId = await records.findStockLocationId(warehouseId, scope, location.id)
    if (!recoveredId) throw error
    await remember(recoveredId)
    return recoveredId
  }
}

export async function importShopifyLocation(input: {
  location: ShopifyLocationNode
  scope: TenantScope
  ctx: CommandRuntimeContext
  mapping: InventoryMapping
  commandBus: InventoryCommands
  records: InventoryRecordLookup
}): Promise<ImportItem> {
  const { location, scope, mapping } = input
  try {
    const mappedWarehouseId = await mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, WAREHOUSE_ENTITY, location.id, scope)
    const mappedLocationId = await mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, WAREHOUSE_LOCATION_ENTITY, location.id, scope)
    if (mappedWarehouseId && mappedLocationId) {
      return {
        externalId: location.id,
        action: 'skip',
        data: { reason: 'already_imported', warehouseId: mappedWarehouseId, locationId: mappedLocationId },
      }
    }

    const { warehouseId, created } = await resolveWarehouseId({ ...input, mappedWarehouseId })
    const locationId = await resolveStockLocationId({ ...input, warehouseId, mappedLocationId })
    return {
      externalId: location.id,
      action: created ? 'create' : 'update',
      data: { warehouseId, locationId },
    }
  } catch (error) {
    return failedItem(location.id, error)
  }
}

export async function importShopifyInventoryItem(input: {
  item: ShopifyInventoryItemNode
  scope: TenantScope
  ctx: CommandRuntimeContext
  mapping: InventoryMapping
  commandBus: InventoryCommands
  performedBy: string
  runId: string
  signal?: AbortSignal
}): Promise<ImportItem[]> {
  const { item } = input
  if (input.signal?.aborted) return []
  if (!item.variantId) {
    return [{ externalId: item.id, action: 'skip', data: { reason: 'variant_not_imported' } }]
  }
  let variantId: string | null
  try {
    variantId = await input.mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, VARIANT_ENTITY, item.variantId, input.scope)
  } catch (error) {
    return [failedItem(item.id, error)]
  }
  if (input.signal?.aborted) return []
  if (!variantId) {
    return [{ externalId: item.id, action: 'skip', data: { reason: 'variant_not_imported' } }]
  }
  if (item.levels.length === 0) {
    return [{ externalId: item.id, action: 'skip', data: { reason: 'no_inventory_levels' } }]
  }
  const items: ImportItem[] = []
  for (const level of item.levels) {
    if (input.signal?.aborted) break
    items.push(await importShopifyInventoryLevel({ ...input, level, variantId }))
  }
  return items
}

async function importShopifyInventoryLevel(input: {
  item: ShopifyInventoryItemNode
  level: ShopifyInventoryLevelNode
  variantId: string
  scope: TenantScope
  ctx: CommandRuntimeContext
  mapping: InventoryMapping
  commandBus: InventoryCommands
  performedBy: string
  runId: string
}): Promise<ImportItem> {
  const externalId = input.level.id || `${input.item.id}:${input.level.locationId}`
  if (input.level.onHand === null || input.level.onHand < 0) {
    return failedItem(externalId, new Error('Shopify inventory level has no on-hand quantity'), 'sync_shopify.inventory_quantity_missing')
  }
  try {
    const warehouseId = await input.mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, WAREHOUSE_ENTITY, input.level.locationId, input.scope)
    const locationId = await input.mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, WAREHOUSE_LOCATION_ENTITY, input.level.locationId, input.scope)
    if (!warehouseId || !locationId) {
      return failedItem(externalId, new Error('Shopify location was not imported'), 'sync_shopify.location_not_imported')
    }
    const { result } = await input.commandBus.execute('wms.inventory.cycleCount', {
      input: {
        organizationId: input.scope.organizationId,
        tenantId: input.scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: input.variantId,
        countedQuantity: input.level.onHand,
        autoAdjust: true,
        reason: 'Shopify inventory sync',
        referenceId: inventoryReferenceId(input.level.locationId, input.item.id, input.runId, input.level.onHand),
        performedBy: input.performedBy,
        metadata: {
          source: 'sync_shopify',
          shopifyLocationGid: input.level.locationId,
          shopifyInventoryItemId: input.item.id,
        },
      },
      ctx: input.ctx,
    })
    const delta = adjustmentDelta(result)
    if (delta === 0) {
      return {
        externalId,
        action: 'skip',
        data: { reason: 'unchanged', warehouseId, locationId, catalogVariantId: input.variantId },
      }
    }
    return {
      externalId,
      action: 'update',
      data: { warehouseId, locationId, catalogVariantId: input.variantId, countedQuantity: input.level.onHand },
    }
  } catch (error) {
    if (isInsufficientStock(error)) {
      return failedItem(externalId, error, 'sync_shopify.insufficient_stock')
    }
    return failedItem(externalId, error)
  }
}

export async function clearMissingShopifyInventoryLevel(input: {
  candidate: InventoryReconciliationCandidate
  scope: TenantScope
  ctx: CommandRuntimeContext
  mapping: InventoryMapping
  commandBus: InventoryCommands
  performedBy: string
  runId: string
  isOwnedBucket(candidate: InventoryReconciliationCandidate): Promise<boolean>
}): Promise<ImportItem> {
  const { candidate } = input
  const externalId = `${candidate.shopifyInventoryItemId}:${candidate.shopifyLocationGid}`
  try {
    const warehouseId = await input.mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, WAREHOUSE_ENTITY, candidate.shopifyLocationGid, input.scope)
    const locationId = await input.mapping.lookupLocalId(SHOPIFY_INTEGRATION_ID, WAREHOUSE_LOCATION_ENTITY, candidate.shopifyLocationGid, input.scope)
    if (warehouseId !== candidate.warehouseId || locationId !== candidate.locationId || !await input.isOwnedBucket(candidate)) {
      return { externalId, action: 'skip', data: { reason: 'inventory_bucket_not_owned' } }
    }
    return importShopifyInventoryLevel({
      ...input,
      item: { id: candidate.shopifyInventoryItemId, variantId: null, levels: [] },
      level: { id: externalId, locationId: candidate.shopifyLocationGid, onHand: 0 },
      variantId: candidate.catalogVariantId,
    })
  } catch (error) {
    return failedItem(externalId, error)
  }
}
