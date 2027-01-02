import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitWmsEvent } from '../events'
import { evaluateLowStock, isBalanceReservable } from '../lib/inventoryPolicy'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import type { CrudIndexerConfig, CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { E } from '#generated/entities.ids.generated'
import {
  Asn,
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  ProductInventoryProfile,
  PutawayTask,
  ReceivingLine,
  Warehouse,
  WarehouseLocation,
  WarehouseZone,
} from '../data/entities'

export { ensureTenantScope }

export type Scope = { tenantId: string; organizationId: string }

export async function lockCatalogVariantForStockWrite(
  em: EntityManager,
  scope: Scope,
  catalogVariantId: string,
): Promise<boolean> {
  const rows = await em.execute<Array<{ id: string }>>(
    `select id from catalog_product_variants
     where id = ? and organization_id = ? and tenant_id = ? and deleted_at is null
     for key share`,
    [catalogVariantId, scope.organizationId, scope.tenantId],
  )
  return rows.length > 0
}

export function resolveScope(
  ctx: CommandRuntimeContext,
  fallback?: { tenantId?: string | null; organizationId?: string | null },
): Scope {
  const tenantId = fallback?.tenantId ?? ctx.auth?.tenantId ?? null
  const organizationId = fallback?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  if (!tenantId || !organizationId) {
    throw new CrudHttpError(400, { error: 'Tenant and organization scope are required.' })
  }
  return { tenantId, organizationId }
}

export async function runInTransaction<TResult>(
  em: EntityManager,
  operation: (trx: EntityManager) => Promise<TResult>,
  options?: { clear?: boolean },
): Promise<TResult> {
  const transactionalEm = em as EntityManager & {
    transactional?: (
      callback: (trx: EntityManager) => Promise<TResult>,
      options?: { clear?: boolean },
    ) => Promise<TResult>
  }
  if (typeof transactionalEm.transactional === 'function') {
    return options
      ? transactionalEm.transactional((trx) => operation(trx), options)
      : transactionalEm.transactional((trx) => operation(trx))
  }
  return operation(em)
}

export function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

export function setNumeric(target: { [key: string]: unknown }, key: string, value: number): void {
  target[key] = toNumericString(value)
}

export function getAvailableQuantity(balance: InventoryBalance): number {
  return toNumber(balance.quantityOnHand) - toNumber(balance.quantityReserved) - toNumber(balance.quantityAllocated)
}

export function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: string }).code
  if (code === '23505') return true
  const name = (error as { name?: string }).name
  return name === 'UniqueConstraintViolationException'
}

type BalanceBucket = {
  warehouseId: string
  locationId: string
  catalogVariantId: string
  lotId?: string
  serialNumber?: string
}

export function inventorySerialFilter(serialNumber?: string | null) {
  const serial = serialNumber?.trim()
  return serial
    ? { serialNumber: serial }
    : { $or: [{ serialNumber: null }, { serialNumber: { $re: '^[[:space:]]*$' } }] }
}

export async function findBalanceBucket(
  em: EntityManager,
  scope: Scope,
  input: BalanceBucket,
  forUpdate = false,
): Promise<InventoryBalance | null | 'duplicate_balance'> {
  const matches = await findWithDecryption<InventoryBalance>(
    em,
    InventoryBalance,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      warehouse: input.warehouseId,
      location: input.locationId,
      catalogVariantId: input.catalogVariantId,
      lot: input.lotId ?? null,
      ...inventorySerialFilter(input.serialNumber),
      deletedAt: null,
    },
    { limit: 2, ...(forUpdate && { lockMode: LockMode.PESSIMISTIC_WRITE }) },
    scope,
  )
  return matches.length > 1 ? 'duplicate_balance' : matches[0] ?? null
}

export async function findExactBalanceForUpdate(
  em: EntityManager,
  scope: Scope,
  input: BalanceBucket,
): Promise<InventoryBalance | null> {
  const balance = await findBalanceBucket(em, scope, input, true)
  if (balance === 'duplicate_balance') throw new CrudHttpError(409, { error: balance })
  return balance
}

/** Takes a PESSIMISTIC_READ (`FOR SHARE`) lock on the warehouse row: stock writers never mutate `wms_warehouses` so concurrent writes share the lock, while archiving (`PESSIMISTIC_WRITE` / `FOR UPDATE` in configuration.ts) and deactivation (`UPDATE` / `FOR NO KEY UPDATE`) still strictly conflict and serialize instead of racing. */
export async function translateWarehouseNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('wms.errors.warehouseNotFound', 'Warehouse not found.')
}

export async function translateWarehouseZoneNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('wms.errors.zoneNotFound', 'Warehouse zone not found.')
}

export async function translateWarehouseLocationNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('wms.errors.locationNotFound', 'Warehouse location not found.')
}

export async function translateInventoryProfileNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('wms.errors.inventoryProfileNotFound', 'Inventory profile not found.')
}

export async function translateAsnNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('wms.backend.asns.detail.notFound', 'ASN not found.')
}

export async function translateReceivingLineNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('wms.errors.receivingLineNotFound', 'Receiving line not found.')
}

export async function translatePutawayTaskNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('wms.errors.putawayTaskNotFound', 'Putaway task not found.')
}

export async function requireWarehouse(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  warehouseId: string,
  scope?: Scope,
): Promise<Warehouse> {
  const resolvedScope = scope ?? resolveScope(ctx)
  const warehouse = await findOneWithDecryption(
    em,
    Warehouse,
    { id: warehouseId, tenantId: resolvedScope.tenantId, organizationId: resolvedScope.organizationId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_READ },
    resolvedScope,
  )
  const notFoundMsg = await translateWarehouseNotFound()
  if (!warehouse) throw new CrudHttpError(404, { error: notFoundMsg })
  ensureTenantScope(ctx, warehouse.tenantId, notFoundMsg)
  ensureOrganizationScope(ctx, warehouse.organizationId)
  return warehouse
}

export async function loadProfileForVariant(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  catalogVariantId: string,
  scope?: Scope,
): Promise<ProductInventoryProfile | null> {
  const resolvedScope = scope ?? resolveScope(ctx)
  const profile = await findOneWithDecryption(
    em,
    ProductInventoryProfile,
    {
      organizationId: resolvedScope.organizationId,
      tenantId: resolvedScope.tenantId,
      catalogVariantId,
      deletedAt: null,
    },
    undefined,
    resolvedScope,
  )
  if (!profile) return null
  ensureTenantScope(ctx, profile.tenantId)
  ensureOrganizationScope(ctx, profile.organizationId)
  return profile
}

/** Falls back to the product-level profile (no variant row) the product edit page saves, matching the fallback `evaluateLowStock` already uses. */
export async function loadEffectiveProfileForVariant(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  catalogVariantId: string,
  scope: Scope,
): Promise<ProductInventoryProfile | null> {
  const variantProfile = await loadProfileForVariant(em, ctx, catalogVariantId, scope)
  if (variantProfile) return variantProfile
  const sql = `select product_id from catalog_product_variants
     where id = ? and organization_id = ? and tenant_id = ? and deleted_at is null
     limit 1`
  const params = [catalogVariantId, scope.organizationId, scope.tenantId]
  const rows = typeof em.getConnection === 'function'
    ? await em.getConnection().execute<Array<{ product_id: string | null }>>(
      sql,
      params,
      'all',
      em.getTransactionContext?.(),
    )
    : typeof em.execute === 'function'
      ? await em.execute<Array<{ product_id: string | null }>>(sql, params)
      : []
  const catalogProductId = Array.isArray(rows) ? rows[0]?.product_id : null
  if (!catalogProductId) return null
  const productProfile = await findOneWithDecryption(
    em,
    ProductInventoryProfile,
    {
      catalogProductId,
      catalogVariantId: null,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  if (!productProfile) return null
  ensureTenantScope(ctx, productProfile.tenantId)
  ensureOrganizationScope(ctx, productProfile.organizationId)
  return productProfile
}

export function requireId(id: string | null | undefined, label: string): string {
  if (typeof id === 'string' && id.trim().length > 0) return id.trim()
  throw new CrudHttpError(400, { error: `${label} id is required.` })
}

export function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function toNumericString(value: number | string | null | undefined, fallback = '0'): string {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return fallback
}

// CRUD indexer configs — used by emitCrudSideEffects to drive query_index updates.
// Cache invalidation cross-aliases (e.g. balance lists invalidated when a reservation mutates)
// are declared in command-level metadata.context.cacheAliases so the command bus picks them up.
export const inventoryBalanceCrudIndexer: CrudIndexerConfig<InventoryBalance> = {
  entityType: E.wms.inventory_balance,
}

export const inventoryReservationCrudIndexer: CrudIndexerConfig<InventoryReservation> = {
  entityType: E.wms.inventory_reservation,
}

export const inventoryMovementCrudIndexer: CrudIndexerConfig<InventoryMovement> = {
  entityType: E.wms.inventory_movement,
}

// Zones are read through the hybrid query engine, which projects `cf:*` out of
// `entity_indexes` rather than joining `custom_field_values`. Without this indexer the
// zone commands write custom field values that no read path can ever see (#5239).
export const warehouseZoneCrudIndexer: CrudIndexerConfig<WarehouseZone> = {
  entityType: E.wms.warehouse_zone,
}

// Warehouse list/search goes through the hybrid query engine. Writing a custom
// field upserts `entity_indexes`; delete must tombstone that row. A leftover
// live index document makes `indexAnyRows` true and hides later warehouses that
// were never indexed (empty combobox on the same integration shard).
export const warehouseCrudIndexer: CrudIndexerConfig<Warehouse> = {
  entityType: E.wms.warehouse,
}

// Location list and picker search (`GET /api/wms/locations?search=...`) run
// through the hybrid query engine and `search_tokens`. Without this indexer,
// newly created or updated locations are missing from `entity_indexes` and
// `search_tokens` until a full reindex (#15000).
export const warehouseLocationCrudIndexer: CrudIndexerConfig<WarehouseLocation> = {
  entityType: E.wms.warehouse_location,
}

// Lot list and Reserve dialog lookup (`GET /api/wms/lots?search=...`) run
// through the hybrid query engine and `search_tokens`. Without this indexer,
// lots created during stock receiving or via lot CRUD commands are missing
// from `entity_indexes` and `search_tokens` until a full reindex (#15157).
export const inventoryLotCrudIndexer: CrudIndexerConfig<InventoryLot> = {
  entityType: E.wms.inventory_lot,
}

export const inventoryLotCrudEvents: CrudEventsConfig<InventoryLot> = {
  module: 'wms',
  entity: 'inventory_lot',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    lotId: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export const inventoryBalanceCrudEvents: CrudEventsConfig<InventoryBalance> = {
  module: 'wms',
  entity: 'inventory_balance',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export const inventoryReservationCrudEvents: CrudEventsConfig<InventoryReservation> = {
  module: 'wms',
  entity: 'inventory_reservation',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export const inventoryMovementCrudEvents: CrudEventsConfig<InventoryMovement> = {
  module: 'wms',
  entity: 'inventory_movement',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export const asnCrudIndexer: CrudIndexerConfig<Asn> = {
  entityType: E.wms.asn,
}

export const receivingLineCrudIndexer: CrudIndexerConfig<ReceivingLine> = {
  entityType: E.wms.receiving_line,
}

export const asnCrudEvents: CrudEventsConfig<Asn> = {
  module: 'wms',
  entity: 'asn',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export const receivingLineCrudEvents: CrudEventsConfig<ReceivingLine> = {
  module: 'wms',
  entity: 'receiving_line',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export const putawayTaskCrudIndexer: CrudIndexerConfig<PutawayTask> = {
  entityType: E.wms.putaway_task,
}

export const putawayTaskCrudEvents: CrudEventsConfig<PutawayTask> = {
  module: 'wms',
  entity: 'putaway_task',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

// Cache alias resource kinds used to extend command-level cache invalidation
// when a single mutation impacts multiple list resources.
export const WMS_INVENTORY_BALANCE_RESOURCE = 'wms.inventoryBalance'
export const WMS_INVENTORY_LOT_RESOURCE = 'wms.inventoryLot'
export const WMS_INVENTORY_RESERVATION_RESOURCE = 'wms.inventoryReservation'
export const WMS_INVENTORY_MOVEMENT_RESOURCE = 'wms.inventoryMovement'
export const WMS_ASN_RESOURCE = 'wms.asn'
export const WMS_RECEIVING_LINE_RESOURCE = 'wms.receivingLine'
export const WMS_PUTAWAY_TASK_RESOURCE = 'wms.putawayTask'

export { ensureOrganizationScope }

const lowStockLogger = createLogger('wms').child({ component: 'inventory-actions' })

export async function loadScopedCatalogProductId(
  em: EntityManager,
  catalogVariantId: string,
  scope: Scope,
): Promise<string | null> {
  const sql = `select product_id from catalog_product_variants
     where id = ? and organization_id = ? and tenant_id = ? and deleted_at is null
     limit 1`
  const params = [catalogVariantId, scope.organizationId, scope.tenantId]
  const rows = typeof em.execute === 'function'
    ? await em.execute<Array<{ product_id: string }>>(sql, params)
    : await em.getConnection().execute<Array<{ product_id: string }>>(sql, params)
  return rows[0]?.product_id ?? null
}

async function listLowStockBalancesForVariant(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  catalogVariantId: string,
  scope: Scope,
) {
  const balances = await findWithDecryption(
    em,
    InventoryBalance,
    {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      catalogVariantId,
      deletedAt: null,
    },
    { populate: ['lot', 'location', 'warehouse'] },
    scope,
  )
  const now = new Date()
  const reservable: InventoryBalance[] = []
  for (const balance of balances) {
    ensureTenantScope(ctx, balance.tenantId)
    ensureOrganizationScope(ctx, balance.organizationId)
    if (isBalanceReservable(balance, now)) reservable.push(balance)
  }
  return reservable
}

export async function emitLowStockEventIfNeeded(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: Scope,
  catalogVariantId: string,
) {
  const profile = await loadEffectiveProfileForVariant(em, ctx, catalogVariantId, scope)
  if (!profile) return

  const balances = await listLowStockBalancesForVariant(em, ctx, catalogVariantId, scope)
  const availableQuantity = balances.reduce((total, balance) => total + getAvailableQuantity(balance), 0)
  const lowStock = evaluateLowStock(profile, availableQuantity)
  if (!lowStock) return

  await emitWmsEvent('wms.inventory.low_stock', {
    id: catalogVariantId,
    catalogVariantId,
    availableQuantity: lowStock.availableQuantity,
    reorderPoint: lowStock.reorderPoint,
    safetyStock: lowStock.safetyStock,
    state: lowStock.state,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }, organizationEventScope(scope))
}

export async function emitLowStockEventSafely(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: Scope,
  catalogVariantId: string,
): Promise<void> {
  try {
    await emitLowStockEventIfNeeded(em, ctx, scope, catalogVariantId)
  } catch (err) {
    lowStockLogger.warn('low-stock check failed', {
      catalogVariantId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      err,
    })
    getTelemetryRuntime()?.reportError(err, { module: 'wms', code: 'wms.low_stock_check_failed' })
  }
}
