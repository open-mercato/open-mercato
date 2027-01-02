// =============================================================================
// WMS Configuration Commands — Undo Policy
// =============================================================================
//
// All warehouse / zone / location / inventory-profile / lot CRUD commands in
// this file follow the standard Open Mercato undoable pattern: each handler
// declares `prepare` (snapshot before), `captureAfter` (snapshot after) and
// `undo` (restore from snapshot) so the generic command-bus undo flow works
// out of the box, mirroring `catalog/commands/categories.ts`.
//
// Undo semantics per kind:
//   - create — undo soft-deletes the created record (`deletedAt = now`).
//   - update — undo restores all scalar/FK fields from the `before` snapshot;
//     re-creates the record with the original id if it was hard-deleted.
//   - delete — undo clears `deletedAt` and restores all fields from snapshot.
//
// Notes for downstream consistency:
//   - Inventory balances / reservations / movements reference these records
//     by FK. Undo does NOT replay those ledger rows; if a warehouse / zone /
//     location was deleted while ledger rows still pointed at it, undoing the
//     delete simply makes those references resolvable again. Live ledger state
//     itself is not rewound — that is the responsibility of the inventory
//     mutation commands' counter-actions documented in `inventory-actions.ts`.
//   - Cascading children (zones inside a warehouse, child locations inside a
//     parent location) are NOT auto-undone; each affected record needs its own
//     undo entry. The audit log preserves enough data per-entity for that.
//   - Primary reassignment demotes sibling warehouses via `nativeUpdate`. Create
//     and update undo payloads capture `demotedPrimariesBefore` so undo restores
//     the previous primary flag on affected siblings.
// =============================================================================
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import {
  assertRecordCommandFeatures,
  resolveInputFeatureScope,
  withRequiredFeatures,
  type CommandFeatureRequirement,
} from './featureGuard'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  emitCrudSideEffects,
  emitCrudUndoSideEffects,
  parseWithCustomFields,
  setCustomFieldsIfAny,
} from '@open-mercato/shared/lib/commands/helpers'
import { loadCustomFieldSnapshot, buildCustomFieldResetMap } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { CrudHttpError, forbidden, isUniqueViolation, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import type { JsonValue } from '@open-mercato/shared/lib/json'
import { E } from '#generated/entities.ids.generated'
import {
  InventoryBalance,
  InventoryLot,
  InventoryReservation,
  type InventoryLotStatus,
  ProductInventoryProfile,
  type InventoryStrategy,
  Warehouse,
  WarehouseLocation,
  type WarehouseLocationType,
  WarehouseZone,
} from '../data/entities'
import {
  inventoryLotCreateSchema,
  inventoryLotDateOrderingSchema,
  inventoryLotUpdateSchema,
  keepClearedInventoryLotDates,
  productInventoryProfileCreateSchema,
  productInventoryProfileUpdateSchema,
  warehouseCreateSchema,
  warehouseLocationCreateSchema,
  warehouseLocationUpdateSchema,
  warehouseUpdateSchema,
  warehouseZoneCreateSchema,
  warehouseZoneUpdateSchema,
  type InventoryLotCreateInput,
  type InventoryLotUpdateInput,
  type ProductInventoryProfileCreateInput,
  type ProductInventoryProfileUpdateInput,
  type WarehouseCreateInput,
  type WarehouseLocationCreateInput,
  type WarehouseLocationUpdateInput,
  type WarehouseUpdateInput,
  type WarehouseZoneCreateInput,
  type WarehouseZoneUpdateInput,
} from '../data/validators'
import {
  ensureOrganizationScope,
  ensureTenantScope,
  normalizeOptionalString,
  requireId,
  toNumericString,
  translateInventoryProfileNotFound,
  translateWarehouseLocationNotFound,
  translateWarehouseNotFound,
  translateWarehouseZoneNotFound,
  warehouseCrudIndexer,
  warehouseLocationCrudIndexer,
  warehouseZoneCrudIndexer,
} from './shared'
import { emitWmsEvent } from '../events'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { invalidateWmsInventoryEnricherCache } from '../lib/invalidateInventoryEnricherCache'

const WAREHOUSE_FEATURES = [['wms.manage_warehouses']] as const
const ZONE_FEATURES = [['wms.manage_zones']] as const
const LOCATION_FEATURES = [['wms.manage_locations']] as const
const INVENTORY_FEATURES = [['wms.manage_inventory']] as const

function resolveScope(ctx: CommandRuntimeContext, fallback?: { tenantId?: string | null; organizationId?: string | null }) {
  return {
    tenantId: fallback?.tenantId ?? ctx.auth?.tenantId ?? null,
    organizationId: fallback?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
  }
}

function resolveEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

async function ensureOrganizationBelongsToTenant(
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  const organizationHierarchy = ctx.container.resolve<OrganizationHierarchyService>('organizationHierarchyService')
  if (typeof organizationHierarchy?.resolveAncestorIds !== 'function') {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
  }
  const ancestorIds = await organizationHierarchy.resolveAncestorIds({
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  if (!Array.isArray(ancestorIds)) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
  }
}

function toJsonValue(value: Record<string, unknown> | null | undefined): JsonValue | null | undefined {
  if (value === undefined) return undefined
  return (value ?? null) as JsonValue | null
}

async function persistWarehouseCustomFields(
  ctx: CommandRuntimeContext,
  warehouse: { id: string; organizationId: string; tenantId: string },
  custom: Record<string, unknown>,
) {
  if (!custom || Object.keys(custom).length === 0) return
  await setCustomFieldsIfAny({
    dataEngine: ctx.container.resolve('dataEngine'),
    entityId: E.wms.warehouse,
    recordId: warehouse.id,
    organizationId: warehouse.organizationId,
    tenantId: warehouse.tenantId,
    values: custom,
  })
}

async function buildCrudLog(
  ctx: CommandRuntimeContext,
  input: { tenantId?: string | null; organizationId?: string | null; id?: string | null } | undefined,
  resultId: string | null,
  actionKey: string,
  fallbackLabel: string,
  resourceKind: string,
) {
  const { translate } = await resolveTranslations()
  return {
    actionLabel: translate(actionKey, fallbackLabel),
    resourceKind,
    resourceId: resultId ?? input?.id ?? null,
    tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
    organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
  }
}

async function loadWarehouse(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  id: string,
  options?: {
    lock?: boolean
    requiredFeatures?: CommandFeatureRequirement
    scope?: { tenantId: string; organizationId: string }
  },
) {
  const filters: Record<string, unknown> = { id, deletedAt: null }
  if (options?.scope) {
    filters.tenantId = options.scope.tenantId
    filters.organizationId = options.scope.organizationId
  }
  const warehouse = await findOneWithDecryption(
    em,
    Warehouse,
    filters,
    options?.lock ? { lockMode: LockMode.PESSIMISTIC_WRITE } : undefined,
    resolveScope(ctx, options?.scope),
  )
  const notFoundMsg = await translateWarehouseNotFound()
  if (!warehouse) throw new CrudHttpError(404, { error: notFoundMsg })
  await assertRecordCommandFeatures(ctx, warehouse, options?.requiredFeatures ?? WAREHOUSE_FEATURES, notFoundMsg)
  return warehouse
}

async function loadZone(em: EntityManager, ctx: CommandRuntimeContext, id: string) {
  const zone = await findOneWithDecryption(em, WarehouseZone, { id, deletedAt: null }, undefined, resolveScope(ctx))
  const notFoundMsg = await translateWarehouseZoneNotFound()
  if (!zone) throw new CrudHttpError(404, { error: notFoundMsg })
  await assertRecordCommandFeatures(ctx, zone, ZONE_FEATURES, notFoundMsg)
  return zone
}

async function loadLocation(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  id: string,
  options?: { lock?: boolean },
) {
  const location = await findOneWithDecryption(
    em,
    WarehouseLocation,
    { id, deletedAt: null },
    options?.lock ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : undefined,
    resolveScope(ctx),
  )
  const notFoundMsg = await translateWarehouseLocationNotFound()
  if (!location) throw new CrudHttpError(404, { error: notFoundMsg })
  await assertRecordCommandFeatures(ctx, location, LOCATION_FEATURES, notFoundMsg)
  return location
}

async function loadProfile(em: EntityManager, ctx: CommandRuntimeContext, id: string) {
  const profile = await findOneWithDecryption(em, ProductInventoryProfile, { id, deletedAt: null }, undefined, resolveScope(ctx))
  const notFoundMsg = await translateInventoryProfileNotFound()
  if (!profile) throw new CrudHttpError(404, { error: notFoundMsg })
  await assertRecordCommandFeatures(ctx, profile, INVENTORY_FEATURES, notFoundMsg)
  return profile
}

async function missingInventoryLot(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw notFound(translate('wms.backend.lot.errors.notFound'))
}

async function loadLot(em: EntityManager, ctx: CommandRuntimeContext, id: string) {
  const lot = await findOneWithDecryption(em, InventoryLot, { id, deletedAt: null }, undefined, resolveScope(ctx))
  if (!lot) return missingInventoryLot()
  await assertRecordCommandFeatures(ctx, lot, INVENTORY_FEATURES, 'wms.backend.lot.errors.notFound')
  return lot
}

// ---------------------------------------------------------------------------
// Snapshot types — used by `prepare` / `captureAfter` / `undo` to round-trip
// the full record through the audit log payload.
// ---------------------------------------------------------------------------

type WarehouseSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  code: string
  isActive: boolean
  isPrimary: boolean
  addressLine1: string | null
  city: string | null
  postalCode: string | null
  country: string | null
  timezone: string | null
  metadata: JsonValue | null
  createdAt: string
  updatedAt: string
  custom?: Record<string, unknown> | null
}

type PrimaryDemotionSnapshot = {
  id: string
  isPrimary: boolean
}

type WarehouseUndoPayload = {
  before?: WarehouseSnapshot | null
  after?: WarehouseSnapshot | null
  demotedPrimariesBefore?: PrimaryDemotionSnapshot[]
}

type WarehouseZoneSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  warehouseId: string
  code: string
  name: string
  priority: number
  metadata: JsonValue | null
  custom?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

type WarehouseZoneUndoPayload = { before?: WarehouseZoneSnapshot | null; after?: WarehouseZoneSnapshot | null }

type WarehouseLocationSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  warehouseId: string
  parentId: string | null
  code: string
  type: WarehouseLocationType
  isActive: boolean
  capacityUnits: string | null
  capacityWeight: string | null
  constraints: JsonValue | null
  metadata: JsonValue | null
  createdAt: string
  updatedAt: string
}

type WarehouseLocationUndoPayload = {
  before?: WarehouseLocationSnapshot | null
  after?: WarehouseLocationSnapshot | null
}

type ProductInventoryProfileSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  catalogProductId: string
  catalogVariantId: string | null
  defaultUom: string
  trackLot: boolean
  trackSerial: boolean
  trackExpiration: boolean
  defaultStrategy: InventoryStrategy
  reorderPoint: string
  safetyStock: string
  metadata: JsonValue | null
  createdAt: string
  updatedAt: string
}

type ProductInventoryProfileUndoPayload = {
  before?: ProductInventoryProfileSnapshot | null
  after?: ProductInventoryProfileSnapshot | null
}

type InventoryLotSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  catalogVariantId: string
  sku: string
  lotNumber: string
  batchNumber: string | null
  manufacturedAt: string | null
  bestBeforeAt: string | null
  expiresAt: string | null
  status: InventoryLotStatus
  metadata: JsonValue | null
  createdAt: string
  updatedAt: string
}

type InventoryLotUndoPayload = { before?: InventoryLotSnapshot | null; after?: InventoryLotSnapshot | null }

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return null
}

function dateOrNull(value: string | Date | null | undefined): Date | null {
  if (!value) return null
  if (value instanceof Date) return value
  if (typeof value === 'string') return new Date(value)
  return null
}

function snapshotWarehouse(record: Warehouse): WarehouseSnapshot {
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    name: record.name,
    code: record.code,
    isActive: !!record.isActive,
    isPrimary: !!record.isPrimary,
    addressLine1: record.addressLine1 ?? null,
    city: record.city ?? null,
    postalCode: record.postalCode ?? null,
    country: record.country ?? null,
    timezone: record.timezone ?? null,
    metadata: (record.metadata ?? null) as JsonValue | null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

async function loadWarehouseSnapshot(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  id: string,
): Promise<WarehouseSnapshot | null> {
  const record = await findOneWithDecryption(em, Warehouse, { id }, undefined, resolveScope(ctx))
  if (!record) return null
  await assertRecordCommandFeatures(ctx, record, WAREHOUSE_FEATURES, await translateWarehouseNotFound())
  const snapshot = snapshotWarehouse(record)
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: E.wms.warehouse,
    recordId: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  })
  snapshot.custom = custom && Object.keys(custom).length ? custom : null
  return snapshot
}

function snapshotWarehouseZone(record: WarehouseZone): WarehouseZoneSnapshot {
  const warehouseId = typeof record.warehouse === 'string' ? record.warehouse : record.warehouse.id
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    warehouseId,
    code: record.code,
    name: record.name,
    priority: record.priority ?? 0,
    metadata: (record.metadata ?? null) as JsonValue | null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

async function loadWarehouseZoneSnapshot(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  id: string,
): Promise<WarehouseZoneSnapshot | null> {
  const record = await findOneWithDecryption(em, WarehouseZone, { id }, undefined, resolveScope(ctx))
  if (!record) return null
  await assertRecordCommandFeatures(ctx, record, ZONE_FEATURES, await translateWarehouseZoneNotFound())
  const snapshot = snapshotWarehouseZone(record)
  // The snapshot always carries custom values because undo has to restore them, and
  // every caller (prepare on update/delete, captureAfter on create/update) feeds undo.
  // For the common tenant that defined no zone custom fields this costs a single
  // `custom_field_values` lookup: `loadCustomFieldValues` returns early on an empty
  // result and never reaches the `custom_field_defs` query.
  snapshot.custom = await loadCustomFieldSnapshot(em, {
    entityId: E.wms.warehouse_zone,
    recordId: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  })
  return snapshot
}

async function writeZoneCustomFields(
  ctx: CommandRuntimeContext,
  zone: { id: string; organizationId: string; tenantId: string },
  values: Record<string, unknown>,
): Promise<void> {
  if (!values || !Object.keys(values).length) return
  await setCustomFieldsIfAny({
    dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
    entityId: E.wms.warehouse_zone,
    recordId: zone.id,
    organizationId: zone.organizationId,
    tenantId: zone.tenantId,
    values,
  })
}

// Zone reads go through the hybrid query engine, which projects `cf:*` from
// `entity_indexes`. Emitting the CRUD side effect is therefore what makes a
// custom field value written above observable through the zones list API — without
// it the value sits in `custom_field_values` that no read path consults (#5239).
// `events` is deliberately omitted: the module already emits `wms.zone.*` itself,
// and adding an events config here would introduce a second, undeclared
// `wms.warehouse_zone.*` event id for the same write.
async function emitWarehouseCrudSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  warehouse: Warehouse,
  origin: 'write' | 'undo' = 'write',
): Promise<void> {
  const options = {
    dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
    action,
    entity: warehouse,
    identifiers: {
      id: warehouse.id,
      organizationId: warehouse.organizationId,
      tenantId: warehouse.tenantId,
    },
    indexer: warehouseCrudIndexer,
  }
  if (origin === 'undo') {
    await emitCrudUndoSideEffects(options)
    return
  }
  await emitCrudSideEffects(options)
}

async function emitZoneCrudSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  zone: WarehouseZone,
  origin: 'write' | 'undo' = 'write',
): Promise<void> {
  const options = {
    dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
    action,
    entity: zone,
    identifiers: {
      id: zone.id,
      organizationId: zone.organizationId,
      tenantId: zone.tenantId,
    },
    indexer: warehouseZoneCrudIndexer,
  }
  if (origin === 'undo') {
    await emitCrudUndoSideEffects(options)
    return
  }
  await emitCrudSideEffects(options)
}

async function emitLocationCrudSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  location: WarehouseLocation,
  origin: 'write' | 'undo' = 'write',
): Promise<void> {
  const options = {
    dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
    action,
    entity: location,
    identifiers: {
      id: location.id,
      organizationId: location.organizationId,
      tenantId: location.tenantId,
    },
    indexer: warehouseLocationCrudIndexer,
  }
  if (origin === 'undo') {
    await emitCrudUndoSideEffects(options)
    return
  }
  await emitCrudSideEffects(options)
}

function snapshotWarehouseLocation(record: WarehouseLocation): WarehouseLocationSnapshot {
  const warehouseId = typeof record.warehouse === 'string' ? record.warehouse : record.warehouse.id
  let parentId: string | null = null
  if (record.parent) {
    parentId = typeof record.parent === 'string' ? record.parent : record.parent.id
  }
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    warehouseId,
    parentId,
    code: record.code,
    type: record.type,
    isActive: !!record.isActive,
    capacityUnits: record.capacityUnits ?? null,
    capacityWeight: record.capacityWeight ?? null,
    constraints: (record.constraints ?? null) as JsonValue | null,
    metadata: (record.metadata ?? null) as JsonValue | null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

async function loadWarehouseLocationSnapshot(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  id: string,
): Promise<WarehouseLocationSnapshot | null> {
  const record = await findOneWithDecryption(em, WarehouseLocation, { id }, undefined, resolveScope(ctx))
  if (!record) return null
  await assertRecordCommandFeatures(ctx, record, LOCATION_FEATURES, await translateWarehouseLocationNotFound())
  return snapshotWarehouseLocation(record)
}

function snapshotInventoryProfile(record: ProductInventoryProfile): ProductInventoryProfileSnapshot {
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    catalogProductId: record.catalogProductId,
    catalogVariantId: record.catalogVariantId ?? null,
    defaultUom: record.defaultUom,
    trackLot: !!record.trackLot,
    trackSerial: !!record.trackSerial,
    trackExpiration: !!record.trackExpiration,
    defaultStrategy: record.defaultStrategy,
    reorderPoint: record.reorderPoint,
    safetyStock: record.safetyStock,
    metadata: (record.metadata ?? null) as JsonValue | null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

async function loadInventoryProfileSnapshot(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  id: string,
): Promise<ProductInventoryProfileSnapshot | null> {
  const record = await findOneWithDecryption(em, ProductInventoryProfile, { id }, undefined, resolveScope(ctx))
  if (!record) return null
  await assertRecordCommandFeatures(ctx, record, INVENTORY_FEATURES, await translateInventoryProfileNotFound())
  return snapshotInventoryProfile(record)
}

function snapshotInventoryLot(record: InventoryLot): InventoryLotSnapshot {
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    catalogVariantId: record.catalogVariantId,
    sku: record.sku,
    lotNumber: record.lotNumber,
    batchNumber: record.batchNumber ?? null,
    manufacturedAt: isoOrNull(record.manufacturedAt ?? null),
    bestBeforeAt: isoOrNull(record.bestBeforeAt ?? null),
    expiresAt: isoOrNull(record.expiresAt ?? null),
    status: record.status,
    metadata: (record.metadata ?? null) as JsonValue | null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

async function loadInventoryLotSnapshot(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  id: string,
): Promise<InventoryLotSnapshot | null> {
  const record = await findOneWithDecryption(em, InventoryLot, { id }, undefined, resolveScope(ctx))
  if (!record) return null
  await assertRecordCommandFeatures(ctx, record, INVENTORY_FEATURES, 'wms.backend.lot.errors.notFound')
  return snapshotInventoryLot(record)
}

async function ensureWarehouseCodeUnique(
  em: EntityManager,
  tenantId: string,
  organizationId: string,
  code: string,
  excludeId?: string,
) {
  const existing = await findOneWithDecryption(
    em,
    Warehouse,
    { tenantId, organizationId, code, deletedAt: null },
    undefined,
    { tenantId, organizationId }
  )
  if (existing && existing.id !== excludeId) {
    throw new CrudHttpError(409, { error: 'Warehouse code already exists in this organization.' })
  }
}

async function loadDemotedPrimarySnapshots(
  em: EntityManager,
  organizationId: string,
  tenantId: string,
  warehouseId: string,
): Promise<PrimaryDemotionSnapshot[]> {
  const siblings = await findWithDecryption(
    em,
    Warehouse,
    {
      organizationId,
      id: { $ne: warehouseId },
      isPrimary: true,
      deletedAt: null,
    },
    undefined,
    { tenantId, organizationId },
  )
  return siblings.map((record) => ({ id: record.id, isPrimary: true }))
}

async function enforcePrimaryWarehouse(
  em: EntityManager,
  organizationId: string,
  tenantId: string,
  warehouseId: string,
): Promise<PrimaryDemotionSnapshot[]> {
  const demotedPrimariesBefore = await loadDemotedPrimarySnapshots(em, organizationId, tenantId, warehouseId)
  if (demotedPrimariesBefore.length === 0) return []
  await em.nativeUpdate(
    Warehouse,
    {
      organizationId,
      id: { $ne: warehouseId },
      isPrimary: true,
      deletedAt: null,
    },
    { isPrimary: false },
  )
  return demotedPrimariesBefore
}

async function rejectInactivePrimaryWarehouse(ctx: CommandRuntimeContext): Promise<never> {
  const { translate } = await resolveTranslations()
  const message = translate(
    'wms.validation.warehouse.inactivePrimary',
    'Inactive warehouses cannot be marked as primary.',
  )
  throw new CrudHttpError(422, { error: message, fieldErrors: { isPrimary: message } })
}

/** Callers must hold a PESSIMISTIC_WRITE (`FOR UPDATE`) lock on `warehouse`'s row (`loadWarehouse(..., { lock: true })`) before calling this, inside the same transaction that then sets `deletedAt` — because inventory commands take PESSIMISTIC_READ (`FOR SHARE`) via `requireWarehouse` (commands/shared.ts) and the reservation service's `requireScopedWarehouse`, `FOR UPDATE` strictly conflicts with `FOR SHARE` so archiving and concurrent stock writes serialize instead of racing. */
async function assertWarehouseHasNoStock(em: EntityManager, warehouse: Warehouse): Promise<void> {
  const stockedBalance = await findOneWithDecryption(
    em,
    InventoryBalance,
    {
      warehouse: warehouse.id,
      tenantId: warehouse.tenantId,
      deletedAt: null,
      $or: [
        { quantityOnHand: { $ne: '0' } },
        { quantityReserved: { $ne: '0' } },
        { quantityAllocated: { $ne: '0' } },
      ],
    },
    { fields: ['id'] },
    { tenantId: warehouse.tenantId },
  )
  if (!stockedBalance) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'wms.validation.warehouse.deleteHasStock',
      'This warehouse still holds inventory. Release its reservations and allocations, then adjust its stock to zero before archiving it.',
    ),
    code: 'warehouse_has_stock',
  })
}

/** Call inside the transaction that sets `deletedAt`, after locking the warehouse and location rows (lockWarehousesInOrder, then lockLocationsInOrder), so archiving a location and a concurrent stock write into it serialize. */
async function assertLocationHasNoStock(
  em: EntityManager,
  location: Pick<WarehouseLocation, 'id' | 'tenantId'>,
): Promise<void> {
  const stockedBalance = await findOneWithDecryption(
    em,
    InventoryBalance,
    {
      location: location.id,
      tenantId: location.tenantId,
      deletedAt: null,
      $or: [
        { quantityOnHand: { $ne: '0' } },
        { quantityReserved: { $ne: '0' } },
        { quantityAllocated: { $ne: '0' } },
      ],
    },
    { fields: ['id'] },
    { tenantId: location.tenantId },
  )
  if (!stockedBalance) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'wms.validation.location.deleteHasStock',
      'This location still holds inventory. Release its reservations and allocations, then move or adjust its stock to zero before archiving it.',
    ),
    code: 'location_has_stock',
  })
}

/** Call inside the transaction that sets `deletedAt`, after locking the lot row; inventory commands take a share lock on the lot (`requireLot`), so archiving it and a concurrent stock write into it serialize. */
async function assertLotHasNoStock(em: EntityManager, lot: InventoryLotIdentity): Promise<void> {
  const stockedBalance = await findOneWithDecryption(
    em,
    InventoryBalance,
    {
      lot: lot.id,
      tenantId: lot.tenantId,
      deletedAt: null,
      $or: [
        { quantityOnHand: { $ne: '0' } },
        { quantityReserved: { $ne: '0' } },
        { quantityAllocated: { $ne: '0' } },
      ],
    },
    { fields: ['id'] },
    { tenantId: lot.tenantId },
  )
  if (!stockedBalance) {
    const scope = { tenantId: lot.tenantId, organizationId: lot.organizationId }
    const activeHold = await findOneWithDecryption(
      em,
      InventoryReservation,
      {
        ...scope,
        status: 'active',
        deletedAt: null,
        $or: [
          { lot: lot.id },
          { metadata: { $contains: { allocatedBuckets: [{ lotId: lot.id }] } } },
        ],
      },
      { fields: ['id'] },
      scope,
    )
    if (!activeHold) return
  }
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'wms.validation.lot.deleteHasStock',
      'This lot still holds inventory. Release its reservations and allocations, then move or adjust its stock to zero before deleting it.',
    ),
    code: 'lot_has_stock',
  })
}

type TrackingProfile = Pick<ProductInventoryProfile, 'tenantId' | 'organizationId' | 'catalogProductId' | 'catalogVariantId' | 'trackLot' | 'trackSerial'>

async function findProductLevelProfile(em: EntityManager, profile: TrackingProfile) {
  const scope = { tenantId: profile.tenantId, organizationId: profile.organizationId }
  return findOneWithDecryption(
    em,
    ProductInventoryProfile,
    { ...scope, catalogProductId: profile.catalogProductId, catalogVariantId: null, deletedAt: null },
    undefined,
    scope,
  )
}

async function assertVariantProfileKeepsTrackedStock(em: EntityManager, profile: TrackingProfile): Promise<void> {
  if (!profile.catalogVariantId) return
  const productProfile = await findProductLevelProfile(em, profile)
  if (!productProfile) return
  await assertProfileChangeKeepsTrackedStock(
    em,
    { ...profile, trackLot: productProfile.trackLot, trackSerial: productProfile.trackSerial },
    { trackLot: profile.trackLot, trackSerial: profile.trackSerial },
  )
}

async function assertProfileChangeKeepsTrackedStock(
  em: EntityManager,
  profile: TrackingProfile,
  next: { trackLot: boolean; trackSerial: boolean } | null,
): Promise<void> {
  let dropsLot = profile.trackLot && !next?.trackLot
  let dropsSerial = profile.trackSerial && !next?.trackSerial
  if (!dropsLot && !dropsSerial) return
  const scope = { tenantId: profile.tenantId, organizationId: profile.organizationId }
  let catalogVariantIds: string[]
  if (profile.catalogVariantId) {
    if (!next) {
      const productProfile = await findProductLevelProfile(em, profile)
      if (productProfile?.trackLot) dropsLot = false
      if (productProfile?.trackSerial) dropsSerial = false
      if (!dropsLot && !dropsSerial) return
    }
    catalogVariantIds = [profile.catalogVariantId]
  } else {
    const variantRows = await em.execute<Array<{ id: string }>>(
      `select id from catalog_product_variants
       where product_id = ? and organization_id = ? and tenant_id = ? and deleted_at is null`,
      [profile.catalogProductId, profile.organizationId, profile.tenantId],
    )
    const variantProfiles = variantRows.length
      ? await findWithDecryption(
          em,
          ProductInventoryProfile,
          { ...scope, catalogVariantId: { $in: variantRows.map((row) => row.id) }, deletedAt: null },
          { fields: ['id', 'catalogVariantId'] },
          scope,
        )
      : []
    const ownProfileVariantIds = new Set(variantProfiles.map((variantProfile) => variantProfile.catalogVariantId?.toLowerCase()))
    catalogVariantIds = variantRows.map((row) => row.id).filter((id) => !ownProfileVariantIds.has(id.toLowerCase()))
  }
  if (!catalogVariantIds.length) return
  const trackedBucket = [
    ...(dropsLot ? [{ lot: { $ne: null } }] : []),
    ...(dropsSerial ? [{ serialNumber: { $ne: null } }] : []),
  ]
  const stockedBalance = await findOneWithDecryption(
    em,
    InventoryBalance,
    {
      ...scope,
      catalogVariantId: { $in: catalogVariantIds },
      deletedAt: null,
      $and: [
        {
          $or: [
            { quantityOnHand: { $ne: '0' } },
            { quantityReserved: { $ne: '0' } },
            { quantityAllocated: { $ne: '0' } },
          ],
        },
        { $or: trackedBucket },
      ],
    },
    { fields: ['id'] },
    scope,
  )
  if (!stockedBalance) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'wms.validation.inventoryProfile.trackedStockRemains',
      'This product still holds lot- or serial-tracked stock. Release its reservations and allocations, then move or adjust that stock to zero before turning off lot or serial tracking or deleting this inventory profile.',
    ),
    code: 'inventory_profile_has_tracked_stock',
  })
}

async function assertLocationHasNoStockOutsideWarehouse(
  em: EntityManager,
  location: Pick<WarehouseLocation, 'id' | 'tenantId'>,
  warehouseId: string,
): Promise<void> {
  const stockedBalance = await findOneWithDecryption(
    em,
    InventoryBalance,
    {
      location: location.id,
      warehouse: { $ne: warehouseId },
      tenantId: location.tenantId,
      deletedAt: null,
      $or: [
        { quantityOnHand: { $ne: '0' } },
        { quantityReserved: { $ne: '0' } },
        { quantityAllocated: { $ne: '0' } },
      ],
    },
    { fields: ['id'] },
    { tenantId: location.tenantId },
  )
  if (!stockedBalance) return
  const { translate } = await resolveTranslations()
  const message = translate(
    'wms.validation.location.moveHasStock',
    'This location still holds inventory. Release its reservations and allocations, then move or adjust its stock to zero before moving the location to another warehouse.',
  )
  throw new CrudHttpError(409, { error: message, code: 'location_has_stock', fieldErrors: { warehouseId: message } })
}

const WMS_WAREHOUSE_PRIMARY_UNIQUE_CONSTRAINT = 'wms_warehouses_org_primary_unique_idx'

/**
 * Defense in depth: a concurrent request can still win the race against the
 * `wms_warehouses_org_primary_unique_idx` partial unique index between this
 * request's demotion step and its own promote-to-primary flush. Translate
 * that residual DB-level conflict into an actionable 409 instead of letting a
 * raw Postgres unique-violation surface as a generic 500 (#4096).
 */
async function rejectPrimaryWarehouseConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  const message = translate(
    'wms.validation.warehouse.primaryConflict',
    'Another warehouse was just set as primary for this organization. Please retry.',
  )
  throw new CrudHttpError(409, { error: message, fieldErrors: { isPrimary: message } })
}

async function restoreDemotedPrimaryWarehouses(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  demotedPrimariesBefore: PrimaryDemotionSnapshot[] | undefined | null,
): Promise<void> {
  if (!demotedPrimariesBefore?.length) return
  for (const snapshot of demotedPrimariesBefore) {
    const record = await findOneWithDecryption(em, Warehouse, { id: snapshot.id }, undefined, resolveScope(ctx))
    if (!record) continue
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    if (snapshot.isPrimary) {
      if (record.deletedAt || !record.isActive) continue
      const currentPrimaries = await loadDemotedPrimarySnapshots(em, record.organizationId, record.tenantId, record.id)
      if (currentPrimaries.length > 0) continue
    }
    record.isPrimary = snapshot.isPrimary
  }
}

async function ensureZoneCodeUnique(
  em: EntityManager,
  warehouseId: string,
  tenantId: string,
  organizationId: string,
  code: string,
  excludeId?: string,
) {
  const existing = await findOneWithDecryption(
    em,
    WarehouseZone,
    { warehouse: warehouseId, tenantId, organizationId, code, deletedAt: null },
    undefined,
    { tenantId, organizationId }
  )
  if (existing && existing.id !== excludeId) {
    throw new CrudHttpError(409, { error: 'Zone code already exists in this warehouse.' })
  }
}

async function ensureLocationCodeUnique(
  em: EntityManager,
  warehouseId: string,
  tenantId: string,
  organizationId: string,
  code: string,
  excludeId?: string,
) {
  const existing = await findOneWithDecryption(
    em,
    WarehouseLocation,
    { warehouse: warehouseId, tenantId, organizationId, code, deletedAt: null },
    undefined,
    { tenantId, organizationId }
  )
  if (existing && existing.id !== excludeId) {
    throw new CrudHttpError(409, { error: 'Location code already exists in this warehouse.' })
  }
}

async function ensureInventoryProfileProductExists(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string; catalogProductId: string },
): Promise<void> {
  const rows = await em.getConnection().execute<Array<{ id: string }>>(
    `select id from catalog_products
     where id = ? and organization_id = ? and tenant_id = ? and deleted_at is null
     limit 1`,
    [scope.catalogProductId, scope.organizationId, scope.tenantId],
  )
  if (rows.length > 0) return

  const { translate } = await resolveTranslations()
  const message = translate('wms.validation.inventoryProfile.productNotFound', 'Select a product available in this organization.')
  throw new CrudHttpError(422, { error: message, fieldErrors: { catalogProductId: message } })
}

async function ensureProfileUniqueness(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    catalogProductId: string
    catalogVariantId?: string | null
  },
  excludeId?: string,
) {
  const where = input.catalogVariantId
    ? {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        catalogVariantId: input.catalogVariantId,
        deletedAt: null,
      }
    : {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        catalogProductId: input.catalogProductId,
        catalogVariantId: null,
        deletedAt: null,
      }
  const existing = await findOneWithDecryption(
    em,
    ProductInventoryProfile,
    where,
    undefined,
    { tenantId: input.tenantId, organizationId: input.organizationId }
  )
  if (existing && existing.id !== excludeId) {
    throw new CrudHttpError(409, { error: 'Inventory profile already exists for this product scope.' })
  }
}

async function ensureVariantBelongsToProduct(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    catalogProductId: string
    catalogVariantId?: string | null
  },
) {
  if (!input.catalogVariantId) return
  const rows = await em.getConnection().execute<Array<{ product_id: string | null }>>(
    `select product_id from catalog_product_variants
     where id = ? and organization_id = ? and tenant_id = ? and deleted_at is null
     limit 1`,
    [input.catalogVariantId, input.organizationId, input.tenantId],
  )
  const variantProductId = rows[0]?.product_id
  if (variantProductId && variantProductId.toLowerCase() === input.catalogProductId.toLowerCase()) return
  const { translate } = await resolveTranslations()
  const message = translate(
    'wms.validation.inventoryProfile.variantProductMismatch',
    'The selected variant does not belong to the selected product.',
  )
  throw new CrudHttpError(422, { error: message, fieldErrors: { catalogVariantId: message } })
}

async function ensureLotUniqueness(
  em: EntityManager,
  input: { tenantId: string; organizationId: string; catalogVariantId: string; lotNumber: string },
  excludeId?: string,
) {
  const existing = await findOneWithDecryption(
    em,
    InventoryLot,
    {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      catalogVariantId: input.catalogVariantId,
      lotNumber: input.lotNumber,
      deletedAt: null,
    },
    undefined,
    { tenantId: input.tenantId, organizationId: input.organizationId }
  )
  if (existing && existing.id !== excludeId) {
    throw new CrudHttpError(409, { error: 'Lot number already exists for this variant.' })
  }
}

function getLocationWarehouseId(location: Pick<WarehouseLocation, 'warehouse'>): string {
  return typeof location.warehouse === 'string' ? location.warehouse : location.warehouse.id
}

/**
 * Acquires PESSIMISTIC_WRITE (`FOR UPDATE`) locks on warehouse rows in deterministic
 * ascending ID order. Inventory mutations take PESSIMISTIC_READ (`FOR SHARE`) via
 * `requireWarehouse` in commands/shared.ts, while warehouse archive and location
 * create/update/delete take PESSIMISTIC_WRITE before touching location rows so
 * structural mutations serialize cleanly against stock writes without deadlocking.
 */
async function lockWarehousesInOrder(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  warehouseIds: string[],
  scope: { tenantId: string; organizationId: string },
): Promise<Map<string, Warehouse>> {
  const uniqueSortedIds = [...new Set(warehouseIds.filter((id) => typeof id === 'string' && id.length > 0))]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const locked = new Map<string, Warehouse>()
  const resolvedScope = resolveScope(ctx, scope)
  for (const warehouseId of uniqueSortedIds) {
    const warehouse = await findOneWithDecryption(
      em,
      Warehouse,
      { id: warehouseId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      resolvedScope,
    )
    if (warehouse) locked.set(warehouseId, warehouse)
  }
  return locked
}

async function lockLocationsInOrder(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  locationIds: string[],
  scope: { tenantId: string; organizationId: string },
  options?: { includeDeletedIds?: ReadonlySet<string> },
): Promise<Map<string, WarehouseLocation>> {
  const uniqueSortedIds = [...new Set(locationIds.filter((id) => typeof id === 'string' && id.length > 0))]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const locked = new Map<string, WarehouseLocation>()
  const resolvedScope = resolveScope(ctx, scope)
  for (const locationId of uniqueSortedIds) {
    const filters: Record<string, unknown> = {
      id: locationId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }
    if (!options?.includeDeletedIds?.has(locationId)) {
      filters.deletedAt = null
    }
    const location = await findOneWithDecryption(
      em,
      WarehouseLocation,
      filters,
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      resolvedScope,
    )
    if (location) locked.set(locationId, location)
  }
  return locked
}

async function throwLocationMovedConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'wms.validation.location.deleteMovedConflict',
      'This location was just moved to another warehouse. Please retry.',
    ),
    code: 'location_moved',
  })
}

async function isLocationInParentChain(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  locationId: string,
  candidateParentId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  const resolvedScope = resolveScope(ctx, scope)
  const visited = new Set<string>()
  let currentId: string | null = candidateParentId
  while (currentId && !visited.has(currentId)) {
    if (currentId === locationId) return true
    visited.add(currentId)
    const current: WarehouseLocation | null = await findOneWithDecryption(
      em,
      WarehouseLocation,
      { id: currentId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      { refresh: true },
      resolvedScope,
    )
    const parent: WarehouseLocation | string | null | undefined = current?.parent
    currentId = parent ? (typeof parent === 'string' ? parent : parent.id) : null
  }
  return false
}

async function throwLocationParentCycle(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(422, {
    error: translate(
      'wms.validation.location.parentCycle',
      'A location cannot be placed under itself or one of its own child locations.',
    ),
    code: 'location_parent_cycle',
  })
}

async function assertLocationHasNoLiveChildren(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  location: Pick<WarehouseLocation, 'id' | 'tenantId' | 'organizationId'>,
): Promise<void> {
  const scope = { tenantId: location.tenantId, organizationId: location.organizationId }
  const child = await findOneWithDecryption(
    em,
    WarehouseLocation,
    { parent: location.id, ...scope, deletedAt: null },
    undefined,
    resolveScope(ctx, scope),
  )
  if (!child) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'wms.validation.location.deleteHasChildren',
      'This location still has child locations. Move or delete them before archiving it.',
    ),
    code: 'location_has_children',
  })
}

async function throwLocationParentWarehouseMismatch(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(422, {
    error: translate(
      'wms.validation.location.parentWarehouseMismatch',
      'Parent location must belong to the same warehouse.',
    ),
    code: 'location_parent_warehouse_mismatch',
  })
}

async function resolveParentLocation(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  warehouseId: string,
  parentId: string | null | undefined,
  options?: { lock?: boolean },
) {
  if (!parentId) return null
  const parent = await loadLocation(em, ctx, parentId, options)
  const parentWarehouseId = getLocationWarehouseId(parent)
  if (parentWarehouseId !== warehouseId) {
    await throwLocationParentWarehouseMismatch()
  }
  return parent
}

async function assertNoChildLocationsOutsideWarehouse(
  em: EntityManager,
  location: Pick<WarehouseLocation, 'id' | 'tenantId' | 'organizationId'>,
  warehouseId: string,
): Promise<void> {
  const scope = { tenantId: location.tenantId, organizationId: location.organizationId }
  const child = await findOneWithDecryption(
    em,
    WarehouseLocation,
    { parent: location.id, warehouse: { $ne: warehouseId }, ...scope, deletedAt: null },
    undefined,
    scope,
  )
  if (!child) return
  const { translate } = await resolveTranslations()
  const message = translate(
    'wms.validation.location.moveHasChildren',
    'This location still has child locations. Move or delete them before moving this location to another warehouse.',
  )
  throw new CrudHttpError(409, { error: message, code: 'location_has_children', fieldErrors: { warehouseId: message } })
}

const createWarehouseCommand: CommandHandler<
  WarehouseCreateInput,
  { warehouseId: string; updatedAt?: string | null; demotedPrimariesBefore?: PrimaryDemotionSnapshot[] }
> = {
  id: 'wms.warehouses.create',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(warehouseCreateSchema, rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    await ensureOrganizationBelongsToTenant(ctx, parsed)
    const em = resolveEm(ctx)
    await ensureWarehouseCodeUnique(em, parsed.tenantId, parsed.organizationId, parsed.code)
    const isActive = parsed.isActive ?? true
    const isPrimary = parsed.isPrimary ?? false
    if (isPrimary && !isActive) {
      await rejectInactivePrimaryWarehouse(ctx)
    }
    const warehouse = em.create(Warehouse, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      name: parsed.name,
      code: parsed.code,
      isActive,
      // Always insert as non-primary first: inserting with isPrimary=true would
      // race the `wms_warehouses_org_primary_unique_idx` partial unique index
      // against an existing sibling primary before that sibling gets demoted
      // below (Postgres checks partial unique indexes per-statement, not at
      // commit time).
      isPrimary: false,
      addressLine1: normalizeOptionalString(parsed.addressLine1),
      city: normalizeOptionalString(parsed.city),
      postalCode: normalizeOptionalString(parsed.postalCode),
      country: normalizeOptionalString(parsed.country),
      timezone: normalizeOptionalString(parsed.timezone),
      metadata: toJsonValue(parsed.metadata),
    })
    let demotedPrimariesBefore: PrimaryDemotionSnapshot[] = []
    try {
      await withAtomicFlush(
        em,
        [
          () => {
            em.persist(warehouse)
          },
          async () => {
            if (!isPrimary) return
            demotedPrimariesBefore = await enforcePrimaryWarehouse(
              em,
              warehouse.organizationId,
              warehouse.tenantId,
              warehouse.id,
            )
          },
          () => {
            if (isPrimary) warehouse.isPrimary = true
          },
        ],
        { transaction: true, label: 'wms.warehouses.create' },
      )
    } catch (err) {
      if (isUniqueViolation(err, WMS_WAREHOUSE_PRIMARY_UNIQUE_CONSTRAINT)) {
        await rejectPrimaryWarehouseConflict()
      }
      throw err
    }
    await persistWarehouseCustomFields(ctx, warehouse, custom)
    await emitWarehouseCrudSideEffects(ctx, 'created', warehouse)
    void emitWmsEvent('wms.warehouse.created', {
      id: warehouse.id,
      warehouseId: warehouse.id,
      tenantId: warehouse.tenantId,
      organizationId: warehouse.organizationId,
    }, organizationEventScope(warehouse)).catch(() => undefined)
    return {
      warehouseId: warehouse.id,
      updatedAt: isoOrNull(warehouse.updatedAt),
      ...(demotedPrimariesBefore.length > 0 ? { demotedPrimariesBefore } : {}),
    }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveEm(ctx)
    return loadWarehouseSnapshot(em, ctx, result.warehouseId)
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.warehouseId ?? null, 'wms.audit.warehouse.create', 'Create warehouse', 'wms.warehouse')
    const after = snapshots?.after as WarehouseSnapshot | undefined
    const demotedPrimariesBefore = result?.demotedPrimariesBefore
    return {
      ...base,
      snapshotAfter: after,
      payload: {
        undo: {
          after,
          ...(demotedPrimariesBefore?.length ? { demotedPrimariesBefore } : {}),
        } satisfies WarehouseUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<WarehouseUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = resolveEm(ctx)
    let record: Warehouse | null = null
    try {
      await withAtomicFlush(
        em,
        [
          async () => {
            record = await findOneWithDecryption(
              em,
              Warehouse,
              { id: after.id },
              { lockMode: LockMode.PESSIMISTIC_WRITE },
              resolveScope(ctx, { tenantId: after.tenantId, organizationId: after.organizationId }),
            )
            if (!record) return
            ensureTenantScope(ctx, record.tenantId)
            ensureOrganizationScope(ctx, record.organizationId)
            if (!record.deletedAt) await assertWarehouseHasNoStock(em, record)
            record.deletedAt = new Date()
          },
          async () => {
            if (!record) return
            await restoreDemotedPrimaryWarehouses(em, ctx, payload.demotedPrimariesBefore)
          },
        ],
        { transaction: true, label: 'wms.warehouses.create.undo' },
      )
    } catch (err) {
      if (isUniqueViolation(err, WMS_WAREHOUSE_PRIMARY_UNIQUE_CONSTRAINT)) {
        await rejectPrimaryWarehouseConflict()
      }
      throw err
    }
    if (!record) return
    await persistWarehouseCustomFields(ctx, after, buildCustomFieldResetMap(undefined, after.custom ?? undefined))
    await emitWarehouseCrudSideEffects(ctx, 'deleted', record, 'undo')
  },
}

const updateWarehouseCommand: CommandHandler<
  WarehouseUpdateInput,
  { warehouseId: string; demotedPrimariesBefore?: PrimaryDemotionSnapshot[] }
> = {
  id: 'wms.warehouses.update',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Warehouse')
    const em = resolveEm(ctx)
    const before = await loadWarehouseSnapshot(em, ctx, id)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(warehouseUpdateSchema, rawInput ?? {})
    const em = resolveEm(ctx)
    const warehouse = await loadWarehouse(em, ctx, parsed.id)
    if (parsed.code !== undefined && parsed.code !== warehouse.code) {
      await ensureWarehouseCodeUnique(em, warehouse.tenantId, warehouse.organizationId, parsed.code, warehouse.id)
    }
    // Resolve the intended isActive/isPrimary state before mutating anything so
    // validation can run before any write. Deactivating (isActive explicitly
    // false in this request) silently auto-clears isPrimary; otherwise ending up
    // primary while inactive is rejected.
    let nextIsActive = warehouse.isActive
    let nextIsPrimary = warehouse.isPrimary
    if (parsed.isActive !== undefined) nextIsActive = parsed.isActive
    if (parsed.isPrimary !== undefined) nextIsPrimary = parsed.isPrimary
    if (parsed.isActive === false && nextIsPrimary) {
      nextIsPrimary = false
    } else if (nextIsPrimary && !nextIsActive) {
      await rejectInactivePrimaryWarehouse(ctx)
    }
    let demotedPrimariesBefore: PrimaryDemotionSnapshot[] = []
    try {
      await withAtomicFlush(
        em,
        [
          () => {
            if (parsed.code !== undefined) warehouse.code = parsed.code
            if (parsed.name !== undefined) warehouse.name = parsed.name
            if (parsed.addressLine1 !== undefined) warehouse.addressLine1 = normalizeOptionalString(parsed.addressLine1)
            if (parsed.city !== undefined) warehouse.city = normalizeOptionalString(parsed.city)
            if (parsed.postalCode !== undefined) warehouse.postalCode = normalizeOptionalString(parsed.postalCode)
            if (parsed.country !== undefined) warehouse.country = normalizeOptionalString(parsed.country)
            if (parsed.timezone !== undefined) warehouse.timezone = normalizeOptionalString(parsed.timezone)
            if (parsed.metadata !== undefined) warehouse.metadata = toJsonValue(parsed.metadata)
            warehouse.isActive = nextIsActive
            // Hold this row's own primary flag at false until siblings are demoted
            // (next phase) so the at-most-one-primary partial unique index never
            // sees two primary rows for the org within the same SQL statement.
            warehouse.isPrimary = false
          },
          async () => {
            if (!nextIsPrimary) return
            demotedPrimariesBefore = await enforcePrimaryWarehouse(
              em,
              warehouse.organizationId,
              warehouse.tenantId,
              warehouse.id,
            )
          },
          () => {
            warehouse.isPrimary = nextIsPrimary
          },
        ],
        { transaction: true, label: 'wms.warehouses.update' },
      )
    } catch (err) {
      if (isUniqueViolation(err, WMS_WAREHOUSE_PRIMARY_UNIQUE_CONSTRAINT)) {
        await rejectPrimaryWarehouseConflict()
      }
      throw err
    }
    await persistWarehouseCustomFields(ctx, warehouse, custom)
    await emitWarehouseCrudSideEffects(ctx, 'updated', warehouse)
    void emitWmsEvent('wms.warehouse.updated', {
      id: warehouse.id,
      warehouseId: warehouse.id,
      tenantId: warehouse.tenantId,
      organizationId: warehouse.organizationId,
    }, organizationEventScope(warehouse)).catch(() => undefined)
    return {
      warehouseId: warehouse.id,
      ...(demotedPrimariesBefore.length > 0 ? { demotedPrimariesBefore } : {}),
    }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveEm(ctx)
    return loadWarehouseSnapshot(em, ctx, result.warehouseId)
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.warehouseId ?? null, 'wms.audit.warehouse.update', 'Update warehouse', 'wms.warehouse')
    const before = snapshots?.before as WarehouseSnapshot | undefined
    const after = snapshots?.after as WarehouseSnapshot | undefined
    const demotedPrimariesBefore = result?.demotedPrimariesBefore
    return {
      ...base,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: {
        undo: {
          before,
          after,
          ...(demotedPrimariesBefore?.length ? { demotedPrimariesBefore } : {}),
        } satisfies WarehouseUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<WarehouseUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveEm(ctx)
    const record = await findOneWithDecryption(
      em,
      Warehouse,
      { id: before.id },
      undefined,
      resolveScope(ctx, { tenantId: before.tenantId, organizationId: before.organizationId }),
    )
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const primaryFlagUnchanged = payload.after?.isPrimary === before.isPrimary
    const restoredPrimary = primaryFlagUnchanged
      ? !!record && record.isPrimary && !record.deletedAt && before.isActive
      : before.isPrimary
    const target = record ?? em.create(Warehouse, {
      id: before.id,
      organizationId: before.organizationId,
      tenantId: before.tenantId,
      name: before.name,
      code: before.code,
      isActive: before.isActive,
      isPrimary: false,
      addressLine1: before.addressLine1,
      city: before.city,
      postalCode: before.postalCode,
      country: before.country,
      timezone: before.timezone,
      metadata: before.metadata,
      createdAt: new Date(before.createdAt),
      updatedAt: new Date(before.updatedAt),
    })
    try {
      await withAtomicFlush(
        em,
        [
          () => {
            if (!record) {
              em.persist(target)
              return
            }
            record.name = before.name
            record.code = before.code
            record.isActive = before.isActive
            record.isPrimary = false
            record.addressLine1 = before.addressLine1
            record.city = before.city
            record.postalCode = before.postalCode
            record.country = before.country
            record.timezone = before.timezone
            record.metadata = before.metadata
            record.deletedAt = null
          },
          async () => {
            if (!restoredPrimary) return
            await enforcePrimaryWarehouse(em, before.organizationId, before.tenantId, before.id)
          },
          () => {
            target.isPrimary = restoredPrimary
          },
          async () => {
            await restoreDemotedPrimaryWarehouses(em, ctx, payload.demotedPrimariesBefore)
          },
        ],
        { transaction: true, label: 'wms.warehouses.update.undo' },
      )
    } catch (err) {
      if (isUniqueViolation(err, WMS_WAREHOUSE_PRIMARY_UNIQUE_CONSTRAINT)) {
        await rejectPrimaryWarehouseConflict()
      }
      throw err
    }
    await persistWarehouseCustomFields(
      ctx,
      before,
      buildCustomFieldResetMap(before.custom ?? undefined, payload.after?.custom ?? undefined),
    )
    await emitWarehouseCrudSideEffects(ctx, 'updated', target, 'undo')
  },
}

const deleteWarehouseCommand: CommandHandler<{ id?: string }, { warehouseId: string }> = {
  id: 'wms.warehouses.delete',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Warehouse')
    const em = resolveEm(ctx)
    const before = await loadWarehouseSnapshot(em, ctx, id)
    return before ? { before } : {}
  },
  async execute(input, ctx) {
    const warehouseId = requireId(input?.id, 'Warehouse')
    const em = resolveEm(ctx)
    let warehouse!: Warehouse
    await withAtomicFlush(
      em,
      [
        async () => {
          warehouse = await loadWarehouse(em, ctx, warehouseId, { lock: true })
          await assertWarehouseHasNoStock(em, warehouse)
        },
        () => {
          warehouse.deletedAt = new Date()
        },
      ],
      { transaction: true, label: 'wms.warehouses.delete' },
    )
    await emitWarehouseCrudSideEffects(ctx, 'deleted', warehouse)
    return { warehouseId: warehouse.id }
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.warehouseId ?? null, 'wms.audit.warehouse.delete', 'Delete warehouse', 'wms.warehouse')
    const before = snapshots?.before as WarehouseSnapshot | undefined
    return { ...base, snapshotBefore: before, payload: { undo: { before } satisfies WarehouseUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<WarehouseUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveEm(ctx)
    let record = await findOneWithDecryption(
      em,
      Warehouse,
      { id: before.id },
      undefined,
      resolveScope(ctx, { tenantId: before.tenantId, organizationId: before.organizationId }),
    )
    if (!record) {
      record = em.create(Warehouse, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        name: before.name,
        code: before.code,
        isActive: before.isActive,
        isPrimary: before.isPrimary,
        addressLine1: before.addressLine1,
        city: before.city,
        postalCode: before.postalCode,
        country: before.country,
        timezone: before.timezone,
        metadata: before.metadata,
        createdAt: new Date(before.createdAt),
        updatedAt: new Date(before.updatedAt),
      })
      em.persist(record)
    } else {
      ensureTenantScope(ctx, before.tenantId)
      ensureOrganizationScope(ctx, before.organizationId)
      record.deletedAt = null
      record.name = before.name
      record.code = before.code
      record.isActive = before.isActive
      record.isPrimary = before.isPrimary
      record.addressLine1 = before.addressLine1
      record.city = before.city
      record.postalCode = before.postalCode
      record.country = before.country
      record.timezone = before.timezone
      record.metadata = before.metadata
    }
    await em.flush()
    await emitWarehouseCrudSideEffects(ctx, 'created', record, 'undo')
  },
}

async function restoreZoneFromSnapshot(em: EntityManager, before: WarehouseZoneSnapshot): Promise<WarehouseZone> {
  const scope = { tenantId: before.tenantId, organizationId: before.organizationId }
  const warehouseRef = await findOneWithDecryption(em, Warehouse, { id: before.warehouseId }, undefined, scope)
  if (!warehouseRef) {
    throw new CrudHttpError(409, { error: 'Cannot undo zone: parent warehouse no longer exists.' })
  }
  let record = await findOneWithDecryption(em, WarehouseZone, { id: before.id }, undefined, scope)
  if (!record) {
    record = em.create(WarehouseZone, {
      id: before.id,
      organizationId: before.organizationId,
      tenantId: before.tenantId,
      warehouse: warehouseRef,
      code: before.code,
      name: before.name,
      priority: before.priority,
      metadata: before.metadata,
      createdAt: new Date(before.createdAt),
      updatedAt: new Date(before.updatedAt),
    })
    em.persist(record)
  } else {
    record.warehouse = warehouseRef
    record.code = before.code
    record.name = before.name
    record.priority = before.priority
    record.metadata = before.metadata
    record.deletedAt = null
  }
  return record
}

const createWarehouseZoneCommand: CommandHandler<WarehouseZoneCreateInput, { zoneId: string }> = {
  id: 'wms.zones.create',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(warehouseZoneCreateSchema, rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    await ensureOrganizationBelongsToTenant(ctx, parsed)
    const em = resolveEm(ctx)
    const warehouse = await loadWarehouse(em, ctx, parsed.warehouseId, {
      requiredFeatures: ZONE_FEATURES,
      scope: { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    })
    await ensureZoneCodeUnique(em, warehouse.id, warehouse.tenantId, warehouse.organizationId, parsed.code)
    const zone = em.create(WarehouseZone, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      warehouse,
      code: parsed.code,
      name: parsed.name,
      priority: parsed.priority ?? 0,
      metadata: toJsonValue(parsed.metadata),
    })
    await em.persist(zone).flush()
    await writeZoneCustomFields(ctx, zone, custom)
    await emitZoneCrudSideEffects(ctx, 'created', zone)
    void emitWmsEvent('wms.zone.created', {
      id: zone.id,
      zoneId: zone.id,
      warehouseId: typeof zone.warehouse === 'string' ? zone.warehouse : zone.warehouse.id,
      tenantId: zone.tenantId,
      organizationId: zone.organizationId,
    }, organizationEventScope(zone)).catch(() => undefined)
    return { zoneId: zone.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveEm(ctx)
    return loadWarehouseZoneSnapshot(em, ctx, result.zoneId)
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.zoneId ?? null, 'wms.audit.zone.create', 'Create warehouse zone', 'wms.zone')
    const after = snapshots?.after as WarehouseZoneSnapshot | undefined
    return { ...base, snapshotAfter: after, payload: { undo: { after } satisfies WarehouseZoneUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<WarehouseZoneUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = resolveEm(ctx)
    const record = await findOneWithDecryption(
      em,
      WarehouseZone,
      { id: after.id },
      undefined,
      resolveScope(ctx, { tenantId: after.tenantId, organizationId: after.organizationId }),
    )
    if (!record) return
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    record.deletedAt = new Date()
    await em.flush()
    await writeZoneCustomFields(ctx, record, buildCustomFieldResetMap(undefined, after.custom))
    await emitZoneCrudSideEffects(ctx, 'deleted', record, 'undo')
  },
}

const updateWarehouseZoneCommand: CommandHandler<WarehouseZoneUpdateInput, { zoneId: string }> = {
  id: 'wms.zones.update',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Zone')
    const em = resolveEm(ctx)
    const before = await loadWarehouseZoneSnapshot(em, ctx, id)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(warehouseZoneUpdateSchema, rawInput ?? {})
    const em = resolveEm(ctx)
    const zone = await loadZone(em, ctx, parsed.id)
    const currentWarehouseId = typeof zone.warehouse === 'string' ? zone.warehouse : zone.warehouse.id
    const warehouse = parsed.warehouseId !== undefined
      ? await loadWarehouse(em, ctx, parsed.warehouseId, {
          requiredFeatures: ZONE_FEATURES,
          scope: { tenantId: zone.tenantId, organizationId: zone.organizationId },
        })
      : null
    const warehouseId = warehouse ? warehouse.id : currentWarehouseId
    const warehouseChanged = warehouseId !== currentWarehouseId
    const code = parsed.code ?? zone.code
    if (code !== zone.code || warehouseChanged) {
      await ensureZoneCodeUnique(em, warehouseId, zone.tenantId, zone.organizationId, code, zone.id)
    }
    if (warehouse) zone.warehouse = warehouse
    zone.code = code
    if (parsed.name !== undefined) zone.name = parsed.name
    if (parsed.priority !== undefined) zone.priority = parsed.priority
    if (parsed.metadata !== undefined) zone.metadata = toJsonValue(parsed.metadata)
    await em.flush()
    await writeZoneCustomFields(ctx, zone, custom)
    await emitZoneCrudSideEffects(ctx, 'updated', zone)
    void emitWmsEvent('wms.zone.updated', {
      id: zone.id,
      zoneId: zone.id,
      warehouseId: typeof zone.warehouse === 'string' ? zone.warehouse : zone.warehouse.id,
      tenantId: zone.tenantId,
      organizationId: zone.organizationId,
    }, organizationEventScope(zone)).catch(() => undefined)
    return { zoneId: zone.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveEm(ctx)
    return loadWarehouseZoneSnapshot(em, ctx, result.zoneId)
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.zoneId ?? null, 'wms.audit.zone.update', 'Update warehouse zone', 'wms.zone')
    const before = snapshots?.before as WarehouseZoneSnapshot | undefined
    const after = snapshots?.after as WarehouseZoneSnapshot | undefined
    return { ...base, snapshotBefore: before, snapshotAfter: after, payload: { undo: { before, after } satisfies WarehouseZoneUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<WarehouseZoneUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveEm(ctx)
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    await ensureZoneCodeUnique(em, before.warehouseId, before.tenantId, before.organizationId, before.code, before.id)
    const record = await restoreZoneFromSnapshot(em, before)
    await em.flush()
    await writeZoneCustomFields(ctx, record, buildCustomFieldResetMap(before.custom, payload?.after?.custom))
    await emitZoneCrudSideEffects(ctx, 'updated', record, 'undo')
  },
}

const deleteWarehouseZoneCommand: CommandHandler<{ id?: string }, { zoneId: string }> = {
  id: 'wms.zones.delete',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Zone')
    const em = resolveEm(ctx)
    const before = await loadWarehouseZoneSnapshot(em, ctx, id)
    return before ? { before } : {}
  },
  async execute(input, ctx) {
    const zoneId = requireId(input?.id, 'Zone')
    const em = resolveEm(ctx)
    const zone = await loadZone(em, ctx, zoneId)
    zone.deletedAt = new Date()
    await em.flush()
    await emitZoneCrudSideEffects(ctx, 'deleted', zone)
    return { zoneId: zone.id }
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.zoneId ?? null, 'wms.audit.zone.delete', 'Delete warehouse zone', 'wms.zone')
    const before = snapshots?.before as WarehouseZoneSnapshot | undefined
    return { ...base, snapshotBefore: before, payload: { undo: { before } satisfies WarehouseZoneUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<WarehouseZoneUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveEm(ctx)
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    await ensureZoneCodeUnique(em, before.warehouseId, before.tenantId, before.organizationId, before.code, before.id)
    const record = await restoreZoneFromSnapshot(em, before)
    await em.flush()
    await writeZoneCustomFields(ctx, record, buildCustomFieldResetMap(before.custom, undefined))
    await emitZoneCrudSideEffects(ctx, 'created', record, 'undo')
  },
}

async function restoreLocationFromSnapshot(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  before: WarehouseLocationSnapshot,
): Promise<WarehouseLocation> {
  const scope = { tenantId: before.tenantId, organizationId: before.organizationId }
  const initialRecord = await findOneWithDecryption(em, WarehouseLocation, { id: before.id, ...scope }, undefined, scope)
  const currentWarehouseId = initialRecord ? getLocationWarehouseId(initialRecord) : null
  const lockedWarehouses = await lockWarehousesInOrder(
    em,
    ctx,
    currentWarehouseId ? [currentWarehouseId, before.warehouseId] : [before.warehouseId],
    scope,
  )
  const warehouseRef = lockedWarehouses.get(before.warehouseId) ?? null
  if (!warehouseRef) {
    throw new CrudHttpError(409, { error: 'Cannot undo location: parent warehouse no longer exists.' })
  }
  const locationIdsToLock = before.parentId ? [before.id, before.parentId] : [before.id]
  const lockedLocations = await lockLocationsInOrder(em, ctx, locationIdsToLock, scope, {
    includeDeletedIds: new Set([before.id]),
  })
  const record = lockedLocations.get(before.id) ?? null
  if (record && !lockedWarehouses.has(getLocationWarehouseId(record))) {
    await throwLocationMovedConflict()
  }
  await ensureLocationCodeUnique(em, before.warehouseId, before.tenantId, before.organizationId, before.code, before.id)
  let parentRef: WarehouseLocation | null = null
  if (before.parentId) {
    const candidateParent = lockedLocations.get(before.parentId) ?? null
    // Parent may have been deleted independently — fall back to root level
    // rather than blocking the undo (the audit log still records the original
    // parent id for manual reconciliation).
    const parentWarehouseId = candidateParent ? getLocationWarehouseId(candidateParent) : null
    if (
      candidateParent &&
      parentWarehouseId === before.warehouseId &&
      !(await isLocationInParentChain(em, ctx, before.id, candidateParent.id, scope))
    ) {
      parentRef = candidateParent
    }
  }
  if (!record) {
    const created = em.create(WarehouseLocation, {
      id: before.id,
      organizationId: before.organizationId,
      tenantId: before.tenantId,
      warehouse: warehouseRef,
      parent: parentRef,
      code: before.code,
      type: before.type,
      isActive: before.isActive,
      capacityUnits: before.capacityUnits,
      capacityWeight: before.capacityWeight,
      constraints: before.constraints,
      metadata: before.metadata,
      createdAt: new Date(before.createdAt),
      updatedAt: new Date(before.updatedAt),
    })
    em.persist(created)
    return created
  }
  if (getLocationWarehouseId(record) !== before.warehouseId) {
    await assertNoChildLocationsOutsideWarehouse(em, record, before.warehouseId)
    await assertLocationHasNoStockOutsideWarehouse(em, record, before.warehouseId)
  }
  record.warehouse = warehouseRef
  record.parent = parentRef
  record.code = before.code
  record.type = before.type
  record.isActive = before.isActive
  record.capacityUnits = before.capacityUnits
  record.capacityWeight = before.capacityWeight
  record.constraints = before.constraints
  record.metadata = before.metadata
  record.deletedAt = null
  return record
}

const locationLogger = createLogger('wms').child({ component: 'location-commands' })

// The inventory enrichers skip staging and dock balances, so a location type
// change moves quantity in and out of the cached Stock column. Both the update
// and its undo drop the tenant's inventory enrichment here, after the commit.
async function afterWarehouseLocationUpdated(
  ctx: CommandRuntimeContext,
  location: Pick<WarehouseLocationSnapshot, 'id' | 'warehouseId' | 'tenantId' | 'organizationId'>,
): Promise<void> {
  await invalidateWmsInventoryEnricherCache(ctx.container, location.tenantId, 'inventory')
  void emitWmsEvent('wms.location.updated', {
    id: location.id,
    locationId: location.id,
    warehouseId: location.warehouseId,
    tenantId: location.tenantId,
    organizationId: location.organizationId,
  }, organizationEventScope(location)).catch((err: unknown) => {
    locationLogger.warn('wms.location.updated event delivery failed', {
      locationId: location.id,
      tenantId: location.tenantId,
      organizationId: location.organizationId,
      err,
    })
    reportTelemetryError(err, { module: 'wms', code: 'wms.location_updated_event_failed' })
  })
}

const createWarehouseLocationCommand: CommandHandler<WarehouseLocationCreateInput, { locationId: string }> = {
  id: 'wms.locations.create',
  async execute(rawInput, ctx) {
    const parsed = warehouseLocationCreateSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    await ensureOrganizationBelongsToTenant(ctx, parsed)
    const em = resolveEm(ctx)
    let location!: WarehouseLocation
    await withAtomicFlush(
      em,
      [
        async () => {
          // Lock order: warehouse row first, then parent location row — serializes
          // child creation with parent location moves and archives.
          const warehouse = await loadWarehouse(em, ctx, parsed.warehouseId, {
            lock: true,
            requiredFeatures: LOCATION_FEATURES,
            scope: { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
          })
          await ensureLocationCodeUnique(em, warehouse.id, warehouse.tenantId, warehouse.organizationId, parsed.code)
          const parent = await resolveParentLocation(em, ctx, warehouse.id, parsed.parentId ?? null, { lock: true })
          location = em.create(WarehouseLocation, {
            organizationId: parsed.organizationId,
            tenantId: parsed.tenantId,
            warehouse,
            code: parsed.code,
            type: parsed.type,
            parent,
            isActive: parsed.isActive ?? true,
            capacityUnits: parsed.capacityUnits !== undefined ? toNumericString(parsed.capacityUnits) : null,
            capacityWeight: parsed.capacityWeight !== undefined ? toNumericString(parsed.capacityWeight) : null,
            constraints: toJsonValue(parsed.constraints),
            metadata: toJsonValue(parsed.metadata),
          })
          em.persist(location)
        },
      ],
      { transaction: true, label: 'wms.locations.create' },
    )
    await emitLocationCrudSideEffects(ctx, 'created', location)
    void emitWmsEvent('wms.location.created', {
      id: location.id,
      locationId: location.id,
      warehouseId: getLocationWarehouseId(location),
      tenantId: location.tenantId,
      organizationId: location.organizationId,
    }, organizationEventScope(location)).catch(() => undefined)
    return { locationId: location.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveEm(ctx)
    return loadWarehouseLocationSnapshot(em, ctx, result.locationId)
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.locationId ?? null, 'wms.audit.location.create', 'Create warehouse location', 'wms.location')
    const after = snapshots?.after as WarehouseLocationSnapshot | undefined
    return { ...base, snapshotAfter: after, payload: { undo: { after } satisfies WarehouseLocationUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<WarehouseLocationUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = resolveEm(ctx)
    const scope = { tenantId: after.tenantId, organizationId: after.organizationId }
    let deletedLocation: WarehouseLocation | null = null
    await withAtomicFlush(
      em,
      [
        async () => {
          const record = await findOneWithDecryption(
            em,
            WarehouseLocation,
            { id: after.id, ...scope },
            undefined,
            resolveScope(ctx, scope),
          )
          if (!record) return
          ensureTenantScope(ctx, record.tenantId)
          ensureOrganizationScope(ctx, record.organizationId)
          if (record.deletedAt) {
            return
          }
          const warehouseId = getLocationWarehouseId(record)
          await lockWarehousesInOrder(em, ctx, [warehouseId], scope)
          const locked = (await lockLocationsInOrder(em, ctx, [record.id], scope)).get(record.id)
          if (!locked) return
          if (getLocationWarehouseId(locked) !== warehouseId) {
            await throwLocationMovedConflict()
          }
          await assertLocationHasNoLiveChildren(em, ctx, locked)
          await assertLocationHasNoStock(em, locked)
          locked.deletedAt = new Date()
          deletedLocation = locked
        },
      ],
      { transaction: true, label: 'wms.locations.create.undo' },
    )
    if (!deletedLocation) return
    await emitLocationCrudSideEffects(ctx, 'deleted', deletedLocation, 'undo')
  },
}

const updateWarehouseLocationCommand: CommandHandler<WarehouseLocationUpdateInput, { locationId: string }> = {
  id: 'wms.locations.update',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Location')
    const em = resolveEm(ctx)
    const before = await loadWarehouseLocationSnapshot(em, ctx, id)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = warehouseLocationUpdateSchema.parse(rawInput ?? {})
    const em = resolveEm(ctx)
    let updatedLocation!: WarehouseLocation
    await withAtomicFlush(
      em,
      [
        async () => {
          const initial = await loadLocation(em, ctx, parsed.id)
          const scope = { tenantId: initial.tenantId, organizationId: initial.organizationId }
          const initialWarehouseId = getLocationWarehouseId(initial)
          const targetWarehouseId = parsed.warehouseId ?? initialWarehouseId
          // Lock warehouses in ascending ID order first (matching inventory-actions'
          // requireWarehouse and wms.locations.delete), then lock location rows in
          // ascending ID order so concurrent receipts, child creates, moves and
          // archives serialize without deadlocking.
          const lockedWarehouses = await lockWarehousesInOrder(
            em,
            ctx,
            [initialWarehouseId, targetWarehouseId],
            scope,
          )
          const locationIdsToLock = parsed.parentId ? [parsed.id, parsed.parentId] : [parsed.id]
          const lockedLocations = await lockLocationsInOrder(em, ctx, locationIdsToLock, scope)
          const location = lockedLocations.get(parsed.id)
          if (!location) throw new CrudHttpError(404, { error: await translateWarehouseLocationNotFound() })
          const currentWarehouseId = getLocationWarehouseId(location)
          if (!lockedWarehouses.has(currentWarehouseId)) {
            await throwLocationMovedConflict()
          }
          let warehouse: Warehouse | null = null
          if (parsed.warehouseId !== undefined) {
            const candidate = lockedWarehouses.get(parsed.warehouseId) ?? null
            const warehouseNotFoundMsg = await translateWarehouseNotFound()
            if (!candidate || candidate.deletedAt) {
              throw new CrudHttpError(404, { error: warehouseNotFoundMsg })
            }
            ensureTenantScope(ctx, candidate.tenantId, warehouseNotFoundMsg)
            ensureOrganizationScope(ctx, candidate.organizationId)
            warehouse = candidate
          }
          const warehouseId = warehouse ? warehouse.id : currentWarehouseId
          const warehouseChanged = warehouseId !== currentWarehouseId
          if (warehouseChanged) {
            await assertNoChildLocationsOutsideWarehouse(em, location, warehouseId)
            await assertLocationHasNoStockOutsideWarehouse(em, location, warehouseId)
          }
          let parent = location.parent ?? null
          if (parsed.parentId !== undefined) {
            if (!parsed.parentId) {
              parent = null
            } else {
              const lockedParent = lockedLocations.get(parsed.parentId)
              const locationNotFoundMsg = await translateWarehouseLocationNotFound()
              if (!lockedParent) throw new CrudHttpError(404, { error: locationNotFoundMsg })
              ensureTenantScope(ctx, lockedParent.tenantId, locationNotFoundMsg)
              ensureOrganizationScope(ctx, lockedParent.organizationId)
              if (getLocationWarehouseId(lockedParent) !== warehouseId) {
                await throwLocationParentWarehouseMismatch()
              }
              if (await isLocationInParentChain(em, ctx, location.id, lockedParent.id, scope)) {
                await throwLocationParentCycle()
              }
              parent = lockedParent
            }
          } else if (warehouseChanged && parent) {
            const current = await findOneWithDecryption(em, WarehouseLocation, { id: parent.id, ...scope, deletedAt: null }, undefined, scope)
            const parentWarehouseId = current ? getLocationWarehouseId(current) : null
            if (parentWarehouseId !== warehouseId) parent = null
          }
          const code = parsed.code ?? location.code
          if (code !== location.code || warehouseChanged) {
            await ensureLocationCodeUnique(em, warehouseId, location.tenantId, location.organizationId, code, location.id)
          }
          if (warehouse) location.warehouse = warehouse
          location.parent = parent
          location.code = code
          if (parsed.type !== undefined) location.type = parsed.type
          if (parsed.isActive !== undefined) location.isActive = parsed.isActive
          if (parsed.capacityUnits !== undefined) location.capacityUnits = toNumericString(parsed.capacityUnits)
          if (parsed.capacityWeight !== undefined) location.capacityWeight = toNumericString(parsed.capacityWeight)
          if (parsed.constraints !== undefined) location.constraints = toJsonValue(parsed.constraints)
          if (parsed.metadata !== undefined) location.metadata = toJsonValue(parsed.metadata)
          updatedLocation = location
        },
      ],
      { transaction: true, label: 'wms.locations.update' },
    )
    await emitLocationCrudSideEffects(ctx, 'updated', updatedLocation)
    await afterWarehouseLocationUpdated(ctx, {
      id: updatedLocation.id,
      warehouseId: getLocationWarehouseId(updatedLocation),
      tenantId: updatedLocation.tenantId,
      organizationId: updatedLocation.organizationId,
    })
    return { locationId: updatedLocation.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveEm(ctx)
    return loadWarehouseLocationSnapshot(em, ctx, result.locationId)
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.locationId ?? null, 'wms.audit.location.update', 'Update warehouse location', 'wms.location')
    const before = snapshots?.before as WarehouseLocationSnapshot | undefined
    const after = snapshots?.after as WarehouseLocationSnapshot | undefined
    return { ...base, snapshotBefore: before, snapshotAfter: after, payload: { undo: { before, after } satisfies WarehouseLocationUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<WarehouseLocationUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveEm(ctx)
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    let restoredLocation!: WarehouseLocation
    await withAtomicFlush(
      em,
      [async () => {
        restoredLocation = await restoreLocationFromSnapshot(em, ctx, before)
      }],
      { transaction: true, label: 'wms.locations.update.undo' },
    )
    await emitLocationCrudSideEffects(ctx, 'updated', restoredLocation, 'undo')
    await afterWarehouseLocationUpdated(ctx, before)
  },
}

const deleteWarehouseLocationCommand: CommandHandler<{ id?: string }, { locationId: string }> = {
  id: 'wms.locations.delete',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Location')
    const em = resolveEm(ctx)
    const before = await loadWarehouseLocationSnapshot(em, ctx, id)
    return before ? { before } : {}
  },
  async execute(input, ctx) {
    const locationId = requireId(input?.id, 'Location')
    const em = resolveEm(ctx)
    let deletedLocation: WarehouseLocation | null = null
    await withAtomicFlush(
      em,
      [
        async () => {
          const initial = await loadLocation(em, ctx, locationId)
          const scope = { tenantId: initial.tenantId, organizationId: initial.organizationId }
          const warehouseId = getLocationWarehouseId(initial)
          await lockWarehousesInOrder(em, ctx, [warehouseId], scope)
          const locked = (await lockLocationsInOrder(em, ctx, [initial.id], scope)).get(initial.id)
          if (!locked) return
          if (getLocationWarehouseId(locked) !== warehouseId) {
            await throwLocationMovedConflict()
          }
          await assertLocationHasNoLiveChildren(em, ctx, locked)
          await assertLocationHasNoStock(em, locked)
          locked.deletedAt = new Date()
          deletedLocation = locked
        },
      ],
      { transaction: true, label: 'wms.locations.delete' },
    )
    if (deletedLocation) {
      await emitLocationCrudSideEffects(ctx, 'deleted', deletedLocation)
    }
    return { locationId }
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.locationId ?? null, 'wms.audit.location.delete', 'Delete warehouse location', 'wms.location')
    const before = snapshots?.before as WarehouseLocationSnapshot | undefined
    return { ...base, snapshotBefore: before, payload: { undo: { before } satisfies WarehouseLocationUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<WarehouseLocationUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveEm(ctx)
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    let restoredLocation!: WarehouseLocation
    await withAtomicFlush(
      em,
      [async () => {
        restoredLocation = await restoreLocationFromSnapshot(em, ctx, before)
      }],
      { transaction: true, label: 'wms.locations.delete.undo' },
    )
    await emitLocationCrudSideEffects(ctx, 'created', restoredLocation, 'undo')
  },
}

async function validateRestoredInventoryProfileProduct(
  em: EntityManager,
  before: ProductInventoryProfileSnapshot,
  record: ProductInventoryProfile | null,
): Promise<void> {
  if (
    !before.catalogVariantId &&
    (!record || record.deletedAt || record.catalogVariantId ||
      record.catalogProductId.toLowerCase() !== before.catalogProductId.toLowerCase())
  ) {
    await ensureInventoryProfileProductExists(em, before)
  }
}

function restoreInventoryProfileFromSnapshot(em: EntityManager, before: ProductInventoryProfileSnapshot, record: ProductInventoryProfile): void {
  record.catalogProductId = before.catalogProductId
  record.catalogVariantId = before.catalogVariantId
  record.defaultUom = before.defaultUom
  record.trackLot = before.trackLot
  record.trackSerial = before.trackSerial
  record.trackExpiration = before.trackExpiration
  record.defaultStrategy = before.defaultStrategy
  record.reorderPoint = before.reorderPoint
  record.safetyStock = before.safetyStock
  record.metadata = before.metadata
  record.deletedAt = null
}

type InventoryProfileEventSource = {
  id: string
  catalogProductId: string
  catalogVariantId?: string | null
  tenantId: string
  organizationId: string
}

function emitInventoryProfileEvent(
  eventId: 'wms.inventory_profile.created' | 'wms.inventory_profile.updated' | 'wms.inventory_profile.deleted',
  profile: InventoryProfileEventSource,
): void {
  void emitWmsEvent(eventId, {
    id: profile.id,
    profileId: profile.id,
    catalogProductId: profile.catalogProductId,
    catalogVariantId: profile.catalogVariantId ?? null,
    tenantId: profile.tenantId,
    organizationId: profile.organizationId,
  }, organizationEventScope(profile)).catch(() => undefined)
}

const createProductInventoryProfileCommand: CommandHandler<ProductInventoryProfileCreateInput, { profileId: string }> = {
  id: 'wms.inventoryProfiles.create',
  async execute(rawInput, ctx) {
    const parsed = productInventoryProfileCreateSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    await ensureOrganizationBelongsToTenant(ctx, parsed)
    const em = resolveEm(ctx)
    if (!parsed.catalogVariantId) await ensureInventoryProfileProductExists(em, parsed)
    await ensureVariantBelongsToProduct(em, parsed)
    await ensureProfileUniqueness(em, parsed)
    const tracking = { trackLot: parsed.trackLot ?? false, trackSerial: parsed.trackSerial ?? false }
    await assertVariantProfileKeepsTrackedStock(em, { ...parsed, ...tracking, catalogVariantId: parsed.catalogVariantId ?? null })
    const profile = em.create(ProductInventoryProfile, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      catalogProductId: parsed.catalogProductId,
      catalogVariantId: parsed.catalogVariantId ?? null,
      defaultUom: parsed.defaultUom,
      trackLot: parsed.trackLot ?? false,
      trackSerial: parsed.trackSerial ?? false,
      trackExpiration: parsed.trackExpiration ?? false,
      defaultStrategy: parsed.defaultStrategy,
      reorderPoint: toNumericString(parsed.reorderPoint),
      safetyStock: toNumericString(parsed.safetyStock),
      metadata: toJsonValue(parsed.metadata),
    })
    await em.persist(profile).flush()
    emitInventoryProfileEvent('wms.inventory_profile.created', profile)
    return { profileId: profile.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveEm(ctx)
    return loadInventoryProfileSnapshot(em, ctx, result.profileId)
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.profileId ?? null, 'wms.audit.inventoryProfile.create', 'Create inventory profile', 'wms.inventoryProfile')
    const after = snapshots?.after as ProductInventoryProfileSnapshot | undefined
    return { ...base, snapshotAfter: after, payload: { undo: { after } satisfies ProductInventoryProfileUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ProductInventoryProfileUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = resolveEm(ctx)
    const record = await findOneWithDecryption(
      em,
      ProductInventoryProfile,
      { id: after.id },
      undefined,
      resolveScope(ctx, { tenantId: after.tenantId, organizationId: after.organizationId }),
    )
    if (!record) return
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    if (!record.deletedAt) await assertProfileChangeKeepsTrackedStock(em, record, null)
    record.deletedAt = new Date()
    await em.flush()
    emitInventoryProfileEvent('wms.inventory_profile.deleted', record)
  },
}

const updateProductInventoryProfileCommand: CommandHandler<ProductInventoryProfileUpdateInput, { profileId: string }> = {
  id: 'wms.inventoryProfiles.update',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Inventory profile')
    const em = resolveEm(ctx)
    const before = await loadInventoryProfileSnapshot(em, ctx, id)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = productInventoryProfileUpdateSchema.parse(rawInput ?? {})
    const em = resolveEm(ctx)
    const profile = await loadProfile(em, ctx, parsed.id)
    const next = {
      tenantId: profile.tenantId,
      organizationId: profile.organizationId,
      catalogProductId: parsed.catalogProductId ?? profile.catalogProductId,
      catalogVariantId: parsed.catalogVariantId !== undefined ? parsed.catalogVariantId ?? null : profile.catalogVariantId ?? null,
    }
    if (
      !next.catalogVariantId &&
      (profile.catalogVariantId || next.catalogProductId.toLowerCase() !== profile.catalogProductId.toLowerCase())
    ) {
      await ensureInventoryProfileProductExists(em, next)
    }
    if (
      parsed.catalogProductId !== undefined ||
      parsed.catalogVariantId !== undefined
    ) {
      if (
        next.catalogProductId.toLowerCase() !== profile.catalogProductId.toLowerCase() ||
        (next.catalogVariantId?.toLowerCase() ?? null) !== (profile.catalogVariantId?.toLowerCase() ?? null)
      ) {
        await ensureVariantBelongsToProduct(em, next)
      }
      await ensureProfileUniqueness(em, next, profile.id)
    }
    await assertProfileChangeKeepsTrackedStock(em, profile, {
      trackLot: parsed.trackLot ?? profile.trackLot,
      trackSerial: parsed.trackSerial ?? profile.trackSerial,
    })
    if (parsed.catalogProductId !== undefined) profile.catalogProductId = parsed.catalogProductId
    if (parsed.catalogVariantId !== undefined) profile.catalogVariantId = parsed.catalogVariantId ?? null
    if (parsed.defaultUom !== undefined) profile.defaultUom = parsed.defaultUom
    if (parsed.trackLot !== undefined) profile.trackLot = parsed.trackLot
    if (parsed.trackSerial !== undefined) profile.trackSerial = parsed.trackSerial
    if (parsed.trackExpiration !== undefined) profile.trackExpiration = parsed.trackExpiration
    if (parsed.defaultStrategy !== undefined) profile.defaultStrategy = parsed.defaultStrategy
    if (parsed.reorderPoint !== undefined) profile.reorderPoint = toNumericString(parsed.reorderPoint)
    if (parsed.safetyStock !== undefined) profile.safetyStock = toNumericString(parsed.safetyStock)
    if (parsed.metadata !== undefined) profile.metadata = toJsonValue(parsed.metadata)
    await em.flush()
    emitInventoryProfileEvent('wms.inventory_profile.updated', profile)
    return { profileId: profile.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveEm(ctx)
    return loadInventoryProfileSnapshot(em, ctx, result.profileId)
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.profileId ?? null, 'wms.audit.inventoryProfile.update', 'Update inventory profile', 'wms.inventoryProfile')
    const before = snapshots?.before as ProductInventoryProfileSnapshot | undefined
    const after = snapshots?.after as ProductInventoryProfileSnapshot | undefined
    return { ...base, snapshotBefore: before, snapshotAfter: after, payload: { undo: { before, after } satisfies ProductInventoryProfileUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ProductInventoryProfileUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveEm(ctx)
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const scope = { tenantId: before.tenantId, organizationId: before.organizationId }
    const record = await findOneWithDecryption(
      em,
      ProductInventoryProfile,
      { id: before.id, ...scope },
      undefined,
      scope,
    )
    await validateRestoredInventoryProfileProduct(em, before, record)
    if (record && !record.deletedAt) {
      await assertProfileChangeKeepsTrackedStock(em, record, { trackLot: before.trackLot, trackSerial: before.trackSerial })
    } else {
      await assertVariantProfileKeepsTrackedStock(em, before)
    }
    if (!record) {
      const restored = em.create(ProductInventoryProfile, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        catalogProductId: before.catalogProductId,
        catalogVariantId: before.catalogVariantId,
        defaultUom: before.defaultUom,
        trackLot: before.trackLot,
        trackSerial: before.trackSerial,
        trackExpiration: before.trackExpiration,
        defaultStrategy: before.defaultStrategy,
        reorderPoint: before.reorderPoint,
        safetyStock: before.safetyStock,
        metadata: before.metadata,
        createdAt: new Date(before.createdAt),
        updatedAt: new Date(before.updatedAt),
      })
      em.persist(restored)
    } else {
      restoreInventoryProfileFromSnapshot(em, before, record)
    }
    await em.flush()
    emitInventoryProfileEvent('wms.inventory_profile.updated', before)
  },
}

const deleteProductInventoryProfileCommand: CommandHandler<{ id?: string }, { profileId: string }> = {
  id: 'wms.inventoryProfiles.delete',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Inventory profile')
    const em = resolveEm(ctx)
    const before = await loadInventoryProfileSnapshot(em, ctx, id)
    return before ? { before } : {}
  },
  async execute(input, ctx) {
    const profileId = requireId(input?.id, 'Inventory profile')
    const em = resolveEm(ctx)
    const profile = await loadProfile(em, ctx, profileId)
    await assertProfileChangeKeepsTrackedStock(em, profile, null)
    profile.deletedAt = new Date()
    await em.flush()
    emitInventoryProfileEvent('wms.inventory_profile.deleted', profile)
    return { profileId: profile.id }
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.profileId ?? null, 'wms.audit.inventoryProfile.delete', 'Delete inventory profile', 'wms.inventoryProfile')
    const before = snapshots?.before as ProductInventoryProfileSnapshot | undefined
    return { ...base, snapshotBefore: before, payload: { undo: { before } satisfies ProductInventoryProfileUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ProductInventoryProfileUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveEm(ctx)
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const scope = { tenantId: before.tenantId, organizationId: before.organizationId }
    const record = await findOneWithDecryption(
      em,
      ProductInventoryProfile,
      { id: before.id, ...scope },
      undefined,
      scope,
    )
    await validateRestoredInventoryProfileProduct(em, before, record)
    if (!record || record.deletedAt) await assertVariantProfileKeepsTrackedStock(em, before)
    if (!record) {
      const restored = em.create(ProductInventoryProfile, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        catalogProductId: before.catalogProductId,
        catalogVariantId: before.catalogVariantId,
        defaultUom: before.defaultUom,
        trackLot: before.trackLot,
        trackSerial: before.trackSerial,
        trackExpiration: before.trackExpiration,
        defaultStrategy: before.defaultStrategy,
        reorderPoint: before.reorderPoint,
        safetyStock: before.safetyStock,
        metadata: before.metadata,
        createdAt: new Date(before.createdAt),
        updatedAt: new Date(before.updatedAt),
      })
      em.persist(restored)
    } else {
      restoreInventoryProfileFromSnapshot(em, before, record)
    }
    await em.flush()
    emitInventoryProfileEvent('wms.inventory_profile.created', before)
  },
}

function restoreInventoryLotFromSnapshot(before: InventoryLotSnapshot, record: InventoryLot): void {
  record.catalogVariantId = before.catalogVariantId
  record.sku = before.sku
  record.lotNumber = before.lotNumber
  record.batchNumber = before.batchNumber
  record.manufacturedAt = dateOrNull(before.manufacturedAt)
  record.bestBeforeAt = dateOrNull(before.bestBeforeAt)
  record.expiresAt = dateOrNull(before.expiresAt)
  record.status = before.status
  record.metadata = before.metadata
  record.deletedAt = null
}

type InventoryLotIdentity = Pick<InventoryLot, 'id' | 'tenantId' | 'organizationId'>

async function lockInventoryLot(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  identity: InventoryLotIdentity,
  includeDeleted = false,
) {
  const { id, tenantId, organizationId } = identity
  ensureTenantScope(ctx, tenantId)
  ensureOrganizationScope(ctx, organizationId)
  return findOneWithDecryption(
    em,
    InventoryLot,
    { id, tenantId, organizationId, ...(includeDeleted ? {} : { deletedAt: null }) },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    { tenantId, organizationId },
  )
}

async function archiveInventoryLot(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  identity: InventoryLotIdentity,
): Promise<InventoryLot | null> {
  let lot: InventoryLot | null = null
  await withAtomicFlush(em, [async () => {
    lot = await lockInventoryLot(em, ctx, identity)
    if (!lot) return
    await assertLotHasNoStock(em, lot)
    lot.deletedAt = new Date()
  }], { transaction: true, label: 'wms.lots.delete' })
  return lot
}

async function restoreInventoryLot(em: EntityManager, ctx: CommandRuntimeContext, before: InventoryLotSnapshot) {
  await withAtomicFlush(em, [async () => {
    let record = await lockInventoryLot(em, ctx, before, true)
    if (!record) {
      record = em.create(InventoryLot, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        catalogVariantId: before.catalogVariantId,
        sku: before.sku,
        lotNumber: before.lotNumber,
        batchNumber: before.batchNumber,
        manufacturedAt: dateOrNull(before.manufacturedAt),
        bestBeforeAt: dateOrNull(before.bestBeforeAt),
        expiresAt: dateOrNull(before.expiresAt),
        status: before.status,
        metadata: before.metadata,
        createdAt: new Date(before.createdAt),
        updatedAt: new Date(before.updatedAt),
      })
      em.persist(record)
      return
    }
    if (record.catalogVariantId.toLowerCase() !== before.catalogVariantId.toLowerCase()) await assertLotHasNoStock(em, record)
    restoreInventoryLotFromSnapshot(before, record)
  }], { transaction: true, label: 'wms.lots.restore' })
}

function emitInventoryLotEvent(
  eventId: 'wms.inventory_lot.created' | 'wms.inventory_lot.updated' | 'wms.inventory_lot.deleted',
  lot: InventoryLotIdentity,
): void {
  void emitWmsEvent(eventId, {
    id: lot.id,
    lotId: lot.id,
    tenantId: lot.tenantId,
    organizationId: lot.organizationId,
  }, organizationEventScope(lot)).catch(() => undefined)
}

const createInventoryLotCommand: CommandHandler<InventoryLotCreateInput, { lotId: string }> = {
  id: 'wms.lots.create',
  async execute(rawInput, ctx) {
    const parsed = inventoryLotCreateSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    await ensureOrganizationBelongsToTenant(ctx, parsed)
    const em = resolveEm(ctx)
    await ensureLotUniqueness(em, parsed)
    const lot = em.create(InventoryLot, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      catalogVariantId: parsed.catalogVariantId,
      sku: parsed.sku,
      lotNumber: parsed.lotNumber,
      batchNumber: normalizeOptionalString(parsed.batchNumber),
      manufacturedAt: parsed.manufacturedAt ?? null,
      bestBeforeAt: parsed.bestBeforeAt ?? null,
      expiresAt: parsed.expiresAt ?? null,
      status: parsed.status ?? 'available',
      metadata: toJsonValue(parsed.metadata),
    })
    await em.persist(lot).flush()
    emitInventoryLotEvent('wms.inventory_lot.created', lot)
    return { lotId: lot.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveEm(ctx)
    return loadInventoryLotSnapshot(em, ctx, result.lotId)
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.lotId ?? null, 'wms.audit.lot.create', 'Create inventory lot', 'wms.inventoryLot')
    const after = snapshots?.after as InventoryLotSnapshot | undefined
    return { ...base, snapshotAfter: after, payload: { undo: { after } satisfies InventoryLotUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<InventoryLotUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = resolveEm(ctx)
    const record = await archiveInventoryLot(em, ctx, after)
    if (!record) return
    emitInventoryLotEvent('wms.inventory_lot.deleted', record)
  },
}

function patchedOrStoredDate(patched: Date | null | undefined, stored: Date | null | undefined): Date | undefined {
  return (patched !== undefined ? patched : stored) ?? undefined
}

const updateInventoryLotCommand: CommandHandler<InventoryLotUpdateInput, { lotId: string }> = {
  id: 'wms.lots.update',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Inventory lot')
    const em = resolveEm(ctx)
    const before = await loadInventoryLotSnapshot(em, ctx, id)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = keepClearedInventoryLotDates(rawInput, inventoryLotUpdateSchema.parse(rawInput ?? {}))
    const em = resolveEm(ctx)
    const initial = await loadLot(em, ctx, parsed.id)
    let lot!: InventoryLot
    await withAtomicFlush(em, [async () => {
      const locked = await lockInventoryLot(em, ctx, initial)
      if (!locked) return missingInventoryLot()
      lot = locked
      if (parsed.manufacturedAt !== undefined || parsed.bestBeforeAt !== undefined || parsed.expiresAt !== undefined) {
        inventoryLotDateOrderingSchema.parse({
          manufacturedAt: patchedOrStoredDate(parsed.manufacturedAt, lot.manufacturedAt),
          bestBeforeAt: patchedOrStoredDate(parsed.bestBeforeAt, lot.bestBeforeAt),
          expiresAt: patchedOrStoredDate(parsed.expiresAt, lot.expiresAt),
        })
      }
      const nextVariantId = parsed.catalogVariantId ?? lot.catalogVariantId
      if (parsed.catalogVariantId && nextVariantId.toLowerCase() !== lot.catalogVariantId.toLowerCase()) {
        await assertLotHasNoStock(em, lot)
      }
      const nextLotNumber = parsed.lotNumber ?? lot.lotNumber
      if (
        parsed.catalogVariantId !== undefined ||
        parsed.lotNumber !== undefined
      ) {
        await ensureLotUniqueness(
          em,
          {
            tenantId: lot.tenantId,
            organizationId: lot.organizationId,
            catalogVariantId: nextVariantId,
            lotNumber: nextLotNumber,
          },
          lot.id,
        )
      }
      if (parsed.catalogVariantId !== undefined) lot.catalogVariantId = parsed.catalogVariantId
      if (parsed.sku !== undefined) lot.sku = parsed.sku
      if (parsed.lotNumber !== undefined) lot.lotNumber = parsed.lotNumber
      if (parsed.batchNumber !== undefined) lot.batchNumber = normalizeOptionalString(parsed.batchNumber)
      if (parsed.manufacturedAt !== undefined) lot.manufacturedAt = parsed.manufacturedAt ?? null
      if (parsed.bestBeforeAt !== undefined) lot.bestBeforeAt = parsed.bestBeforeAt ?? null
      if (parsed.expiresAt !== undefined) lot.expiresAt = parsed.expiresAt ?? null
      if (parsed.status !== undefined) lot.status = parsed.status
      if (parsed.metadata !== undefined) lot.metadata = toJsonValue(parsed.metadata)
      if (parsed.notes !== undefined) {
        const existing =
          lot.metadata && typeof lot.metadata === 'object' && !Array.isArray(lot.metadata)
            ? { ...(lot.metadata as Record<string, unknown>) }
            : {}
        const trimmedNotes = parsed.notes.trim()
        if (trimmedNotes) existing.notes = trimmedNotes
        else delete existing.notes
        lot.metadata = toJsonValue(existing)
      }
    }], { transaction: true, label: 'wms.lots.update' })
    emitInventoryLotEvent('wms.inventory_lot.updated', lot)
    return { lotId: lot.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveEm(ctx)
    return loadInventoryLotSnapshot(em, ctx, result.lotId)
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.lotId ?? null, 'wms.audit.lot.update', 'Update inventory lot', 'wms.inventoryLot')
    const before = snapshots?.before as InventoryLotSnapshot | undefined
    const after = snapshots?.after as InventoryLotSnapshot | undefined
    return { ...base, snapshotBefore: before, snapshotAfter: after, payload: { undo: { before, after } satisfies InventoryLotUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<InventoryLotUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveEm(ctx)
    await restoreInventoryLot(em, ctx, before)
    emitInventoryLotEvent('wms.inventory_lot.updated', before)
  },
}

const deleteInventoryLotCommand: CommandHandler<{ id?: string }, { lotId: string }> = {
  id: 'wms.lots.delete',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Inventory lot')
    const em = resolveEm(ctx)
    const before = await loadInventoryLotSnapshot(em, ctx, id)
    return before ? { before } : {}
  },
  async execute(input, ctx) {
    const lotId = requireId(input?.id, 'Inventory lot')
    const em = resolveEm(ctx)
    const initial = await loadLot(em, ctx, lotId)
    const lot = await archiveInventoryLot(em, ctx, initial)
    if (!lot) return missingInventoryLot()
    emitInventoryLotEvent('wms.inventory_lot.deleted', lot)
    return { lotId }
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.lotId ?? null, 'wms.audit.lot.delete', 'Delete inventory lot', 'wms.inventoryLot')
    const before = snapshots?.before as InventoryLotSnapshot | undefined
    return { ...base, snapshotBefore: before, payload: { undo: { before } satisfies InventoryLotUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<InventoryLotUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveEm(ctx)
    await restoreInventoryLot(em, ctx, before)
    emitInventoryLotEvent('wms.inventory_lot.created', before)
  },
}

registerCommand(withRequiredFeatures(createWarehouseCommand, WAREHOUSE_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(updateWarehouseCommand, WAREHOUSE_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(deleteWarehouseCommand, WAREHOUSE_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(createWarehouseZoneCommand, ZONE_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(updateWarehouseZoneCommand, ZONE_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(deleteWarehouseZoneCommand, ZONE_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(createWarehouseLocationCommand, LOCATION_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(updateWarehouseLocationCommand, LOCATION_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(deleteWarehouseLocationCommand, LOCATION_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(createProductInventoryProfileCommand, INVENTORY_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(updateProductInventoryProfileCommand, INVENTORY_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(deleteProductInventoryProfileCommand, INVENTORY_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(createInventoryLotCommand, INVENTORY_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(updateInventoryLotCommand, INVENTORY_FEATURES, resolveInputFeatureScope))
registerCommand(withRequiredFeatures(deleteInventoryLotCommand, INVENTORY_FEATURES, resolveInputFeatureScope))
