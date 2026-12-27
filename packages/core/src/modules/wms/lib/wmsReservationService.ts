// =============================================================================
// wmsReservationService — A1 extraction
// =============================================================================
//
// `.ai/specs/analysis/ANALYSIS-2026-10-26-availability-release-5.md` finding A1:
// `wms.inventory.reserve`/`.release` each fork their own `EntityManager`
// (`commands/inventory-actions.ts` `resolveEm`) and open their own transaction
// on it. In MikroORM v7 a fork carries no transaction context, so a caller
// that wants to "compose" those commands inside its own transaction (the
// future `availability.reserve`/`.release`/`.commit`, Phase 2 of the same
// analysis) cannot — the wms side opens a second transaction on another
// connection and the two wait on each other's locks.
//
// The fix is additive and behaviour-preserving: this service is the SAME
// reserve/release logic the commands ran before, parameterized so the caller
// supplies the `EntityManager` (`trx`) instead of the service forking its
// own. `commands/inventory-actions.ts`'s `wms.inventory.reserve`/`.release`
// are now thin wrappers that fork `em` exactly as they did before this
// extraction and hand it to this service — zero behaviour change for every
// existing caller. A future in-process caller that is already inside a
// transaction instead passes ITS OWN `trx` directly, so
// `reserveInTransaction`/`releaseInTransaction` write inside that ambient
// transaction: `runInTransaction` (`../commands/shared`) calls
// `em.transactional()`, which opens a transaction on a fresh fork and a
// savepoint inside an already-open one, so the caller still owns the commit
// and a rolled-back caller transaction takes these writes with it.
import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { badRequest, conflict, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { emitCrudSideEffects, flushCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { LockMode, type FilterQuery } from '@mikro-orm/core'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { emitWmsEvent } from '../events'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
  type InventoryReservationSourceType,
  type InventoryStrategy,
} from '../data/entities'
import type {
  InventoryReservationCreateInput,
  InventoryReservationReleaseInput,
} from '../data/validators'
import {
  isBalanceLocationReservable,
  isLotEligible,
  isReservableLocationType,
  resolveReservationStrategyFromProfile,
  sortBucketsForStrategy,
  type InventoryStrategyBucket,
} from './inventoryPolicy'
import { buildReservationIdempotencyKey } from './inventoryIdempotency'
import { buildSqlInClause } from './sqlInClause'
import { computeSellableQuantities } from './availabilityCalculation'
import {
  resolvePrimaryWarehouseId,
  sortWarehouseAvailabilityForReservation,
  type WarehouseAvailability,
} from './primaryWarehousePolicy'
import {
  emitLowStockEventSafely,
  ensureOrganizationScope,
  ensureTenantScope,
  getAvailableQuantity,
  inventoryBalanceCrudEvents,
  inventoryBalanceCrudIndexer,
  inventoryReservationCrudEvents,
  inventoryReservationCrudIndexer,
  isUniqueConstraintError,
  loadEffectiveProfileForVariant,
  lockCatalogVariantForStockWrite,
  resolveScope,
  runInTransaction,
  setNumeric,
  toNumber,
  toNumericString,
  type Scope,
} from '../commands/shared'

export type AllocationBucket = {
  balanceId: string
  locationId: string
  lotId: string | null
  serialNumber: string | null
  quantity: number
  idempotencyKeyVersion?: 2
}

export type ReservationMetadata = {
  allocatedBuckets?: AllocationBucket[]
  allocationState?: 'reserved' | 'allocated'
  strategy?: InventoryStrategy
  releasedReason?: string
  releasedAt?: string
  allocatedAt?: string
  pendingAllocationEvent?: { deliveryId: string; quantity: string; leasedUntil: number }
  lastTrimmedReason?: string
  lastTrimmedAt?: string
  releaseOperations?: Record<string, string>
  /** Set on a row `convertInTransaction` moved from a checkout hold to its order; such a row never counts as covering. */
  convertedFromCheckout?: boolean
  /** How much of this `order` row a conversion of the same order already counted as covering (§4.4). */
  coverageClaimedForOrderConversion?: number
  [key: string]: unknown
}

export type ReserveInTransactionResult = {
  reservationId: string
  allocatedBuckets: Array<{ locationId: string; lotId: string | null; quantity: string }>
  tenantId: string
  organizationId: string
  warehouseId: string
  catalogVariantId: string
  quantity: number
  reservationEntity: InventoryReservation
  touchedBalances: InventoryBalance[]
  idempotentReplay: boolean
}

export type ReleaseInTransactionResult = {
  reservationId: string
  warehouseId: string
  catalogVariantId: string
  quantity: string
  tenantId: string
  organizationId: string
  reservationEntity: InventoryReservation
  touchedBalances: InventoryBalance[]
  alreadyReleased?: boolean
  idempotentReplay?: boolean
}

export type ReleaseInTransactionOptions = {
  /**
   * Source types the caller may not release. The public `wms.inventory.release` command passes
   * `['checkout']`: those rows belong to `availability`'s hold lifecycle, whose own paths pass no options.
   */
  rejectSourceTypes?: InventoryReservationSourceType[]
  /**
   * Optional command-layer authorization check run against the loaded reservation row before
   * mutating it, so descendant-scope lookups still verify RBAC in the reservation's own org.
   */
  authorizeReservation?: (reservation: InventoryReservation) => Promise<void>
}

export type ReserveInTransactionOptions = {
  /** The checkout hold this row belongs to; it becomes part of the row's idempotency key (RL-36). */
  holdId?: string
}

export type WmsSideEffects = {
  reservations?: Array<{ entity: InventoryReservation; action: 'created' | 'updated' }>
  balances?: Array<{ entity: InventoryBalance; action: 'updated' }>
  /** Released rows; each one emits `wms.inventory.released` with the released quantity. */
  released?: Array<{ reservationId: string; warehouseId: string; catalogVariantId: string; quantity: string }>
}

export type ReserveLinesForCheckoutLineInput = {
  key: string
  catalogProductId: string
  catalogVariantId: string
  quantity: number
  /** `up_to_sellable` holds `min(quantity, sellable)` (a backorder line); `exact` holds `quantity` or fails the call. */
  mode: 'exact' | 'up_to_sellable'
}

export type ReserveLinesForCheckoutLineResult = {
  key: string
  sellable: number
  heldQuantity: number
  reservationIds: string[]
}

export type ReserveLinesForCheckoutShortfallLine = {
  key: string
  requested: number
  sellable: number
}

export type ReserveLinesForCheckoutInput = {
  scope: Scope
  lines: ReserveLinesForCheckoutLineInput[]
  sourceType: 'checkout' | 'order'
  sourceId: string
  /** The hold the rows belong to: each hold gets its own `wms` rows, never another hold's (RL-36). */
  holdId: string
  expiresAt: Date | null
  warehouseIds?: string[] | null
}

export type ReserveLinesForCheckoutResult =
  | { ok: true; lines: ReserveLinesForCheckoutLineResult[]; sideEffects: WmsSideEffects }
  | { ok: false; lines: ReserveLinesForCheckoutShortfallLine[] }

export type ConvertInTransactionInput = {
  tenantId: string
  organizationId: string
  reservationId: string
  sourceType: 'order'
  sourceId: string
  /** The hold's own `sourceId`; a row owned by another source is `not_convertible`. */
  expectedSourceId?: string
  /** The checkout hold the row belongs to; the rebuilt key keeps it (RL-36). */
  holdId?: string
}

export type ConvertNotConvertibleReason = 'missing' | 'not_active' | 'not_checkout' | 'source_mismatch'

export type ConvertInTransactionResult = {
  reservationId: string
  reservationEntity: InventoryReservation | null
  outcome: 'converted' | 'already_converted' | 'covered_released' | 'not_convertible'
  reason?: ConvertNotConvertibleReason
  touchedBalances: InventoryBalance[]
  /** Set for `covered_released` and for a `converted` row shrunk by its cover. */
  releasedQuantity?: string
}

export type LockOrderDemandInput = {
  scope: Scope
  orderId: string
  lines: Array<{ catalogProductId: string; catalogVariantId: string }>
  warehouseIds?: string[] | null
}

const QUANTITY_EPSILON = 0.000001

const COVERED_RELEASE_REASON = 'covered_by_order_reservation'

const logger = createLogger('wms').child({ component: 'wms-reservation-service' })

function compareIds(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function roundQuantity(value: number): number {
  return Number(value.toFixed(4))
}

function scopePredicate(scope: Scope): Scope {
  return { tenantId: scope.tenantId, organizationId: scope.organizationId }
}

// A reservation lookup by id must accept the actor's currently *selected*
// organization even when the row itself lives under one of that org's
// descendants (e.g. an admin viewing parent org P releases a reservation the
// console shows for child org C). `ctx.organizationScope.filterIds` already
// carries that descendant-expanded set for whichever org is selected
// (`resolveOrganizationScope`, directory module). Only trust it when the
// caller's resolved scope IS the selected org — an explicit cross-org claim
// (input organizationId different from the session selection) keeps the
// strict equality predicate, so a mismatched sibling org still 404s instead
// of leaking another org's reservation (see the two-scope regression in
// `wmsReservationService.integration.test.ts`).
function reservationLookupPredicate(ctx: CommandRuntimeContext, scope: Scope): Record<string, unknown> {
  const orgScope = ctx.organizationScope
  if (orgScope && orgScope.selectedId === scope.organizationId && Array.isArray(orgScope.filterIds)) {
    return { tenantId: scope.tenantId, organizationId: { $in: orgScope.filterIds } }
  }
  return scopePredicate(scope)
}

function resolveAuthorizedScope(
  ctx: CommandRuntimeContext,
  input: { tenantId: string; organizationId: string },
): Scope {
  ensureTenantScope(ctx, input.tenantId)
  ensureOrganizationScope(ctx, input.organizationId)
  return resolveScope(ctx, input)
}

/** Takes a PESSIMISTIC_READ (`FOR SHARE`) lock on the warehouse row for the same reason as `requireWarehouse` in commands/shared.ts: concurrent stock writers share the lock, while archiving (`PESSIMISTIC_WRITE` / `FOR UPDATE` in configuration.ts) and deactivation (`UPDATE` / `FOR NO KEY UPDATE`) strictly conflict and serialize (`refresh: true` observes committed changes via EvalPlanQual). */
async function requireScopedWarehouse(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  warehouseId: string,
  scope: Scope,
): Promise<Warehouse> {
  const warehouse = await findOneWithDecryption(
    em,
    Warehouse,
    { id: warehouseId, ...scopePredicate(scope), deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_READ, refresh: true },
    scope,
  )
  if (!warehouse) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
  ensureTenantScope(ctx, warehouse.tenantId)
  ensureOrganizationScope(ctx, warehouse.organizationId)
  return warehouse
}

/** Takes a PESSIMISTIC_READ (`FOR SHARE`) lock on a warehouse row without requiring it to be live: a conversion keeps the global lock order even for a row whose warehouse was archived, without blocking concurrent stock writers. */
async function lockWarehouseRow(em: EntityManager, scope: Scope, warehouseId: string): Promise<void> {
  await findOneWithDecryption(
    em,
    Warehouse,
    { id: warehouseId, ...scopePredicate(scope) },
    { lockMode: LockMode.PESSIMISTIC_READ },
    scope,
  )
}

function compareCreatedAtThenId(left: InventoryReservation, right: InventoryReservation): number {
  const leftTime = left.createdAt instanceof Date ? left.createdAt.getTime() : 0
  const rightTime = right.createdAt instanceof Date ? right.createdAt.getTime() : 0
  if (leftTime !== rightTime) return leftTime - rightTime
  return compareIds(left.id, right.id)
}

async function findScopedExactBalanceForUpdate(
  em: EntityManager,
  scope: Scope,
  input: {
    warehouseId: string
    locationId: string
    catalogVariantId: string
    lotId?: string
    serialNumber?: string
  },
): Promise<InventoryBalance | null> {
  return findOneWithDecryption(
    em,
    InventoryBalance,
    {
      ...scopePredicate(scope),
      warehouse: input.warehouseId,
      location: input.locationId,
      catalogVariantId: input.catalogVariantId,
      lot: input.lotId ?? null,
      serialNumber: input.serialNumber ?? null,
      deletedAt: null,
    },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
}

export function extractReservationMetadata(reservation: InventoryReservation): ReservationMetadata {
  if (!reservation.metadata || typeof reservation.metadata !== 'object' || Array.isArray(reservation.metadata)) {
    return {}
  }
  return { ...(reservation.metadata as Record<string, unknown>) }
}

function releaseOperation(ctx: CommandRuntimeContext, input: InventoryReservationReleaseInput) {
  const key = ctx.request?.headers.get('idempotency-key') ?? input.metadata?.idempotencyKey
  if (key == null) return null
  if (typeof key !== 'string' || !key.trim() || key.length > 255) throw badRequest('invalid_idempotency_key')
  const signature = JSON.stringify([input.quantity, input.reason, input.reasonCode, input.rejectIfAllocated ?? false])
  return {
    key: createHash('sha256').update(key.trim()).digest('hex'),
    signature: createHash('sha256').update(signature).digest('hex'),
    quantity: input.quantity === undefined ? null : toNumericString(input.quantity),
  }
}

export async function requireReservation(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  reservationId: string,
  scope?: Scope,
  lock = false,
): Promise<InventoryReservation> {
  const resolvedScope = scope ?? resolveScope(ctx)
  const reservation = await findOneWithDecryption(
    em,
    InventoryReservation,
    { id: reservationId, ...reservationLookupPredicate(ctx, resolvedScope), deletedAt: null },
    lock ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : undefined,
    resolvedScope,
  )
  if (!reservation) throw new CrudHttpError(404, { error: 'Inventory reservation not found.' })
  ensureTenantScope(ctx, reservation.tenantId)
  ensureOrganizationScope(ctx, reservation.organizationId)
  return reservation
}

function reservationBalancePredicate(ctx: CommandRuntimeContext, scope: Scope): Record<string, unknown> {
  const filterIds = ctx.organizationScope?.filterIds
  if (Array.isArray(filterIds) && filterIds.includes(scope.organizationId)) {
    return { tenantId: scope.tenantId, organizationId: { $in: filterIds } }
  }
  return scopePredicate(scope)
}

/** Reservations written before the reserve path enforced organization scope can be stored under a parent organization while their buckets charge a descendant organization's balance, so the lookup by balance id accepts the actor's whole authorized organization set and then re-checks the row that was found. */
export async function findReservationBucketBalance(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: Scope,
  reservation: InventoryReservation,
  bucket: AllocationBucket,
): Promise<InventoryBalance | null> {
  const warehouseId =
    typeof reservation.warehouse === 'string'
      ? reservation.warehouse
      : reservation.warehouse.id

  if (typeof bucket.balanceId === 'string' && bucket.balanceId.length > 0) {
    const balance = await findOneWithDecryption(
      em,
      InventoryBalance,
      { id: bucket.balanceId, ...reservationBalancePredicate(ctx, scope), deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      scope,
    )
    if (balance) {
      ensureTenantScope(ctx, balance.tenantId)
      ensureOrganizationScope(ctx, balance.organizationId)
      return balance
    }
  }

  return findScopedExactBalanceForUpdate(em, scope, {
    warehouseId,
    locationId: bucket.locationId,
    catalogVariantId: reservation.catalogVariantId,
    lotId: bucket.lotId ?? undefined,
    serialNumber: bucket.serialNumber ?? undefined,
  })
}

export async function lockAllocationBuckets(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  reservation: InventoryReservation,
  buckets: AllocationBucket[],
) {
  const scope = { tenantId: reservation.tenantId, organizationId: reservation.organizationId }
  const warehouseId = warehouseIdOf(reservation)
  const authorized = reservationBalancePredicate(ctx, scope)
  const locationIds = [...new Set(buckets.map((bucket) => bucket.locationId))]
  const lotIds = [...new Set(buckets.flatMap((bucket) => bucket.lotId ? [bucket.lotId] : []))]
  const lock = { lockMode: LockMode.PESSIMISTIC_READ, refresh: true, orderBy: { id: 'asc' } } as const
  const locations = await findWithDecryption(em, WarehouseLocation, {
    ...authorized, id: { $in: locationIds }, warehouse: warehouseId, deletedAt: null,
  }, lock, scope)
  if (locations.length !== locationIds.length || locations.some((location) => !isReservableLocationType(location.type))) {
    throw conflict('invalid_tracking_state')
  }
  const lots = lotIds.length ? await findWithDecryption(em, InventoryLot, {
    ...authorized, id: { $in: lotIds }, catalogVariantId: reservation.catalogVariantId, deletedAt: null,
  }, lock, scope) : []
  const locked = new Map<string, { balance: InventoryBalance; quantity: number }>()
  for (const bucket of buckets) {
    const balance = await findReservationBucketBalance(em, ctx, scope, reservation, bucket)
    if (!balance) throw conflict('invalid_tracking_state')
    const quantity = (locked.get(balance.id)?.quantity ?? 0) + bucket.quantity
    const locationId = typeof balance.location === 'string' ? balance.location : balance.location.id
    const lotId = typeof balance.lot === 'string' ? balance.lot : balance.lot?.id ?? null
    if (
      locationId !== bucket.locationId ||
      lotId !== (bucket.lotId ?? null) ||
      balance.catalogVariantId !== reservation.catalogVariantId ||
      toNumber(balance.quantityReserved) < quantity - QUANTITY_EPSILON
    ) throw conflict('invalid_tracking_state')
    locked.set(balance.id, { balance, quantity })
  }
  const now = new Date()
  if (lots.length !== lotIds.length || lots.some((lot) => !isLotEligible(lot, now))) {
    throw conflict('invalid_tracking_state')
  }
  return [...locked.values()]
}

async function bucketBalanceExistsOutsideLookupScope(
  em: EntityManager,
  tenantId: string,
  bucket: AllocationBucket,
): Promise<boolean> {
  if (typeof bucket.balanceId !== 'string' || bucket.balanceId.length === 0) return false
  const matches = await em.count(InventoryBalance, { id: bucket.balanceId, tenantId, deletedAt: null })
  return matches > 0
}

async function emitBalanceDriftIfNeeded(
  balance: InventoryBalance,
  field: 'quantityReserved' | 'quantityAllocated',
  attemptedValue: number,
  scope: Scope,
  reservationId: string,
) {
  if (attemptedValue >= -0.000001) return
  await emitWmsEvent('wms.inventory.balance_drift', {
    id: balance.id,
    balanceId: balance.id,
    reservationId,
    field,
    attemptedValue: toNumericString(attemptedValue),
    clampedValue: '0',
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }, organizationEventScope(scope)).catch(() => undefined)
}

export function enforceNonNegativeBalance(
  balance: InventoryBalance,
  field: 'quantityReserved' | 'quantityAllocated',
  nextValue: number,
  reservationId: string,
  scope: Scope,
): void {
  if (nextValue < -0.000001) {
    void emitBalanceDriftIfNeeded(balance, field, nextValue, scope, reservationId)
    throw new CrudHttpError(409, { error: 'balance_integrity_violation' })
  }
  setNumeric(balance as unknown as Record<string, unknown>, field, nextValue)
}

function resolveLotFromBalance(balance: InventoryBalance): InventoryLot | null {
  const lotRaw = balance.lot ?? null
  if (!lotRaw || typeof lotRaw === 'string') return null
  return lotRaw
}

export function balanceHasEligibleLot(balance: InventoryBalance, now: Date): boolean {
  const lot = resolveLotFromBalance(balance)
  return isLotEligible(lot, now)
}

function buildBucketKey(input: {
  warehouseId: string
  locationId: string
  catalogVariantId: string
  lotId: string | null
  serialNumber: string | null
}): string {
  return [
    input.warehouseId,
    input.locationId,
    input.catalogVariantId,
    input.lotId ?? '',
    input.serialNumber ?? '',
  ].join('::')
}

function serializeAllocationBuckets(buckets: AllocationBucket[]): Array<{ locationId: string; lotId: string | null; quantity: string }> {
  return buckets.map((bucket) => ({
    locationId: bucket.locationId,
    lotId: bucket.lotId,
    quantity: toNumericString(bucket.quantity),
  }))
}

async function findExistingActiveReservationByIdempotencyKey(
  em: EntityManager,
  scope: Scope,
  idempotencyKey: string,
): Promise<InventoryReservation | null> {
  return findOneWithDecryption(
    em,
    InventoryReservation,
    {
      ...scopePredicate(scope),
      idempotencyKey,
      status: 'active',
      deletedAt: null,
    },
    undefined,
    scope,
  )
}

async function listCandidateBalances(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  input: {
    warehouseId: string
    catalogVariantId: string
    lotId?: string
    serialNumber?: string
  },
  scope: Scope,
) {
  const where: Record<string, unknown> = {
    ...scopePredicate(scope),
    warehouse: input.warehouseId,
    catalogVariantId: input.catalogVariantId,
    deletedAt: null,
  }
  if (input.lotId) where.lot = input.lotId
  if (input.serialNumber) where.serialNumber = input.serialNumber
  const balances = await findWithDecryption(
    em,
    InventoryBalance,
    where,
    {
      lockMode: LockMode.PESSIMISTIC_WRITE,
      orderBy: { createdAt: 'asc', id: 'asc' },
    },
    scope,
  )
  // Populate relations outside the locking query: MikroORM propagates `lockMode`
  // onto populated relations (both JOINED `FOR UPDATE OF i0, l2` and SELECT_IN
  // `SELECT ... FOR UPDATE`), which would lock `wms_warehouse_locations` after
  // `wms_inventory_balances` and AB-BA deadlock with `putaway.complete` (locks
  // target location first) or concurrent reserves on other SKUs sharing bins.
  if (balances.length > 0 && typeof em.populate === 'function') {
    await em.populate(balances, ['lot', 'location'])
  }
  const reservable: InventoryBalance[] = []
  for (const balance of balances) {
    ensureTenantScope(ctx, balance.tenantId)
    ensureOrganizationScope(ctx, balance.organizationId)
    // Staging/dock are inbound holding locations — not pick/reserve candidates
    // (Phase 2: ASN receive must not reserve staging stock and block putaway).
    if (!isBalanceLocationReservable(balance)) continue
    if (balance.location.deletedAt) continue
    reservable.push(balance)
  }
  return reservable
}

async function loadReceivedAtByBucket(
  em: EntityManager,
  balances: InventoryBalance[],
  scope: Scope,
): Promise<Map<string, Date>> {
  if (balances.length === 0) return new Map()
  const locationIds = Array.from(
    new Set(
      balances.map((balance) => (typeof balance.location === 'string' ? balance.location : balance.location.id)),
    ),
  )
  const warehouseId = typeof balances[0].warehouse === 'string' ? balances[0].warehouse : balances[0].warehouse.id
  const catalogVariantId = balances[0].catalogVariantId
  const movements = await findWithDecryption(
    em,
    InventoryMovement,
    {
      tenantId: scope.tenantId,
      warehouse: warehouseId,
      catalogVariantId,
      deletedAt: null,
      $or: [
        { locationFrom: { $in: locationIds } },
        { locationTo: { $in: locationIds } },
      ],
    },
    {
      orderBy: { receivedAt: 'asc' },
    },
    scope,
  )
  const map = new Map<string, Date>()
  for (const movement of movements) {
    const locationIdRaw = movement.locationTo ?? movement.locationFrom ?? null
    const locationId =
      typeof locationIdRaw === 'string'
        ? locationIdRaw
        : locationIdRaw?.id ?? null
    if (!locationId) continue
    const lotIdRaw = movement.lot ?? null
    const lotId = typeof lotIdRaw === 'string' ? lotIdRaw : lotIdRaw?.id ?? null
    const key = buildBucketKey({
      warehouseId,
      locationId,
      catalogVariantId: movement.catalogVariantId,
      lotId,
      serialNumber: movement.serialNumber ?? null,
    })
    if (!map.has(key)) {
      map.set(key, movement.receivedAt)
    }
  }
  return map
}

type BalanceSortRow = InventoryStrategyBucket & { balance: InventoryBalance }

function sortBalancesForStrategy(
  balances: InventoryBalance[],
  strategy: InventoryStrategy,
  receiptMap: Map<string, Date>,
): InventoryBalance[] {
  const rows: BalanceSortRow[] = balances.map((balance) => {
    const warehouseId = typeof balance.warehouse === 'string' ? balance.warehouse : balance.warehouse.id
    const locationId = typeof balance.location === 'string' ? balance.location : balance.location.id
    const lotIdRaw = balance.lot ?? null
    const lotId = typeof lotIdRaw === 'string' ? lotIdRaw : lotIdRaw?.id ?? null
    const lot = typeof balance.lot === 'string' ? null : balance.lot
    return {
      balance,
      warehouseId,
      locationId,
      catalogVariantId: balance.catalogVariantId,
      createdAt: balance.createdAt,
      lotId,
      lotExpiresAt: lot?.expiresAt ?? null,
      serialNumber: balance.serialNumber ?? null,
    }
  })
  const sorted = sortBucketsForStrategy(rows, strategy, receiptMap)
  return sorted.map((row) => row.balance)
}

async function resolveReservationStrategy(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  input: InventoryReservationCreateInput,
  scope: Scope,
): Promise<{ strategy: InventoryStrategy; prioritizeExpiry: boolean }> {
  const profile = await loadEffectiveProfileForVariant(em, ctx, input.catalogVariantId, scope)
  const requested = resolveReservationStrategyFromProfile(profile, input.strategy)
  return { strategy: requested === 'fefo' ? 'fifo' : requested, prioritizeExpiry: requested === 'fefo' }
}

function requireSufficientAvailability(remaining: number) {
  if (remaining > 0.000001) {
    throw new CrudHttpError(409, { error: 'insufficient_stock' })
  }
}

/**
 * Every wms writer locks the warehouse row before its balances (`PESSIMISTIC_READ` / `FOR SHARE` in
 * `requireScopedWarehouse` and `requireWarehouse`; `PESSIMISTIC_WRITE` / `FOR UPDATE` in warehouse
 * archiving). The gate reads its candidate warehouses without a lock, then acquires `PESSIMISTIC_READ`
 * locks ordered by id, so it never holds a balance while waiting for a warehouse and never blocks
 * concurrent stock writes. Only active warehouses contribute stock to the gate.
 */
async function lockCandidateWarehouses(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: Scope,
  variantIds: string[],
  warehouseIds?: string[] | null,
): Promise<string[]> {
  if (variantIds.length === 0) return []
  const variantClause = buildSqlInClause('catalog_variant_id', variantIds)
  const warehouseClause = warehouseIds && warehouseIds.length > 0 ? buildSqlInClause('warehouse_id', warehouseIds) : null
  const rows = await em.execute<Array<{ warehouse_id: string }>>(
    `select distinct warehouse_id from wms_inventory_balances
     where tenant_id = ? and organization_id = ? and ${variantClause.sql}${warehouseClause ? ` and ${warehouseClause.sql}` : ''}
       and deleted_at is null`,
    [scope.tenantId, scope.organizationId, ...variantClause.params, ...(warehouseClause?.params ?? [])],
  )
  const candidateIds = Array.from(new Set(rows.map((row) => row.warehouse_id))).sort(compareIds)
  if (candidateIds.length === 0) return []
  const warehouses = await findWithDecryption(
    em,
    Warehouse,
    { id: { $in: candidateIds }, ...scopePredicate(scope), deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_READ, orderBy: { id: 'asc' }, refresh: true },
    scope,
  )
  for (const warehouse of warehouses) {
    ensureTenantScope(ctx, warehouse.tenantId)
    ensureOrganizationScope(ctx, warehouse.organizationId)
  }
  return warehouses.filter((warehouse) => warehouse.isActive).map((warehouse) => warehouse.id)
}

/**
 * Locks the balance rows through the ORM in the order every wms writer uses (D-R5-AV7): variant id,
 * then `(created_at, id)`. Staging/dock balances stay locked but are not returned, so the gate never
 * counts quantity that `reserveInTransaction` would refuse to allocate.
 */
async function lockCandidateBalances(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: Scope,
  variantIds: string[],
  warehouseIds: string[],
): Promise<InventoryBalance[]> {
  if (variantIds.length === 0 || warehouseIds.length === 0) return []
  const balances = await findWithDecryption(
    em,
    InventoryBalance,
    {
      ...scopePredicate(scope),
      catalogVariantId: { $in: variantIds },
      warehouse: { $in: warehouseIds },
      deletedAt: null,
    },
    {
      lockMode: LockMode.PESSIMISTIC_WRITE,
      orderBy: { catalogVariantId: 'asc', createdAt: 'asc', id: 'asc' },
    },
    scope,
  )
  // Populate outside the locking query so `wms_warehouse_locations` and
  // `wms_inventory_lots` are not locked `FOR UPDATE` (see listCandidateBalances).
  if (balances.length > 0 && typeof em.populate === 'function') {
    await em.populate(balances, ['lot', 'location'])
  }
  const reservable: InventoryBalance[] = []
  for (const balance of balances) {
    ensureTenantScope(ctx, balance.tenantId)
    ensureOrganizationScope(ctx, balance.organizationId)
    if (!isBalanceLocationReservable(balance)) continue
    if (balance.location.deletedAt) continue
    reservable.push(balance)
  }
  return reservable
}

/**
 * Takes the `FOR KEY SHARE` lock every stock write takes on a catalog variant, for each line variant
 * in id order, after the balance locks (where `reserveInTransaction` takes it too). Returns the
 * variants that are still live; a missing or soft-deleted variant is a shortfall line (§4.1).
 */
async function lockLiveLineVariants(em: EntityManager, scope: Scope, variantIds: string[]): Promise<Set<string>> {
  const variantClause = buildSqlInClause('id', [...variantIds].sort(compareIds))
  const rows = await em.execute<Array<{ id: string }>>(
    `select id from catalog_product_variants
     where ${variantClause.sql} and organization_id = ? and tenant_id = ? and deleted_at is null
     order by id for key share`,
    [...variantClause.params, scope.organizationId, scope.tenantId],
  )
  return new Set(rows.map((row) => row.id))
}

type SafetyStockProfileRow = {
  catalog_product_id: string
  catalog_variant_id: string | null
  safety_stock: string | number | null
  reorder_point: string | number | null
}

function toProfileRow(row: ProductInventoryProfile): SafetyStockProfileRow {
  return {
    catalog_product_id: row.catalogProductId,
    catalog_variant_id: row.catalogVariantId ?? null,
    safety_stock: row.safetyStock,
    reorder_point: row.reorderPoint,
  }
}

async function loadVariantSafetyStockRows(
  em: EntityManager,
  scope: Scope,
  variantIds: string[],
): Promise<SafetyStockProfileRow[]> {
  if (variantIds.length === 0) return []
  const rows = await findWithDecryption(
    em,
    ProductInventoryProfile,
    { ...scopePredicate(scope), catalogVariantId: { $in: variantIds }, deletedAt: null },
    undefined,
    scope,
  )
  return rows.map(toProfileRow)
}

async function loadProductPoolRows(
  em: EntityManager,
  scope: Scope,
  productIds: string[],
): Promise<SafetyStockProfileRow[]> {
  if (productIds.length === 0) return []
  const rows = await findWithDecryption(
    em,
    ProductInventoryProfile,
    { ...scopePredicate(scope), catalogProductId: { $in: productIds }, catalogVariantId: null, deletedAt: null },
    undefined,
    scope,
  )
  return rows.map(toProfileRow)
}

async function loadActiveVariantIdsByProduct(
  em: EntityManager,
  scope: Scope,
  productIds: string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>()
  if (productIds.length === 0) return result
  const productClause = buildSqlInClause('product_id', productIds)
  const rows = await em.execute<Array<{ id: string; product_id: string }>>(
    `select id, product_id from catalog_product_variants
     where organization_id = ? and tenant_id = ? and ${productClause.sql} and is_active = true and deleted_at is null`,
    [scope.organizationId, scope.tenantId, ...productClause.params],
  )
  for (const row of rows) {
    const list = result.get(row.product_id) ?? []
    list.push(row.id)
    result.set(row.product_id, list)
  }
  return result
}

type GateLockPlan = {
  lineVariantIds: string[]
  poolRows: SafetyStockProfileRow[]
  rollups: Array<{ productId: string; variantIds: string[] }>
  lockVariantIds: string[]
  activeWarehouseIds: string[]
}

/**
 * The variants a gate call over `lines` can touch (the line variants plus every active variant of a
 * pooled product) and the warehouses holding their balances, narrowed by `warehouseIds` and locked by
 * id. Shared by the gate and `lockOrderDemandInTransaction`, so a commit locks exactly the warehouse
 * rows its re-gate can touch, before any demand lock.
 */
async function lockGateWarehouses(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: Scope,
  lines: Array<{ catalogProductId: string; catalogVariantId: string }>,
  warehouseIds?: string[] | null,
): Promise<GateLockPlan> {
  const lineVariantIds = Array.from(new Set(lines.map((line) => line.catalogVariantId)))
  const productIds = Array.from(new Set(lines.map((line) => line.catalogProductId))).sort(compareIds)
  const poolRows = await loadProductPoolRows(em, scope, productIds)
  const pooledProductIds = Array.from(new Set(poolRows.map((row) => row.catalog_product_id))).sort(compareIds)
  const activeVariantsByProduct = await loadActiveVariantIdsByProduct(em, scope, pooledProductIds)
  const rollups = pooledProductIds.map((productId) => ({
    productId,
    variantIds: Array.from(
      new Set([
        ...(activeVariantsByProduct.get(productId) ?? []),
        ...lines.filter((line) => line.catalogProductId === productId).map((line) => line.catalogVariantId),
      ]),
    ).sort(compareIds),
  }))
  const lockVariantIds = Array.from(
    new Set([...lineVariantIds, ...rollups.flatMap((rollup) => rollup.variantIds)]),
  ).sort(compareIds)
  const activeWarehouseIds = await lockCandidateWarehouses(em, ctx, scope, lockVariantIds, warehouseIds)
  return { lineVariantIds, poolRows, rollups, lockVariantIds, activeWarehouseIds }
}

/** The gate's input to the §4.2 sellable computation: the locked rows, eligible lots only, summed per variant. */
function aggregateAvailableByVariant(balances: InventoryBalance[], now: Date): Map<string, number> {
  const result = new Map<string, number>()
  for (const balance of balances) {
    if (!balanceHasEligibleLot(balance, now)) continue
    result.set(balance.catalogVariantId, (result.get(balance.catalogVariantId) ?? 0) + getAvailableQuantity(balance))
  }
  return result
}

/** Raw available quantity per warehouse of one variant, used only to order the warehouses (A7). */
function warehouseAvailabilityForVariant(
  balances: InventoryBalance[],
  now: Date,
  catalogVariantId: string,
): WarehouseAvailability[] {
  const byWarehouse = new Map<string, number>()
  for (const balance of balances) {
    if (balance.catalogVariantId !== catalogVariantId) continue
    if (!balanceHasEligibleLot(balance, now)) continue
    const warehouseId = typeof balance.warehouse === 'string' ? balance.warehouse : balance.warehouse.id
    byWarehouse.set(warehouseId, (byWarehouse.get(warehouseId) ?? 0) + getAvailableQuantity(balance))
  }
  return Array.from(byWarehouse.entries())
    .sort(([left], [right]) => compareIds(left, right))
    .map(([warehouseId, available]) => ({ warehouseId, available }))
    .filter((bucket) => bucket.available > QUANTITY_EPSILON)
}

function reportSideEffectFailure(err: unknown, attributes: Record<string, string>): void {
  logger.warn('reservation side effect failed after commit', { ...attributes, err })
  getTelemetryRuntime()?.reportError(err, { module: 'wms', code: 'wms.reservation_side_effects_failed', attributes })
}

function warehouseIdOf(reservation: InventoryReservation): string {
  return typeof reservation.warehouse === 'string' ? reservation.warehouse : reservation.warehouse.id
}

const RESERVATION_DEMAND_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?, 0))'

function reservationDemandLockKey(
  scope: Scope,
  input: { sourceType: InventoryReservationSourceType; sourceId: string; catalogVariantId: string },
): string {
  return [
    'wms:inventory-reservation-demand',
    scope.organizationId.toLowerCase(),
    input.sourceType,
    input.sourceId.toLowerCase(),
    input.catalogVariantId.toLowerCase(),
  ].join(':')
}

async function loadActiveReservedQuantity(
  em: EntityManager,
  scope: Scope,
  input: { sourceType: InventoryReservationSourceType; sourceId: string; catalogVariantId: string },
): Promise<number> {
  const rows = await findWithDecryption(
    em,
    InventoryReservation,
    {
      ...scopePredicate(scope),
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      catalogVariantId: input.catalogVariantId,
      status: 'active',
      deletedAt: null,
    },
    undefined,
    scope,
  )
  return rows.reduce((sum, row) => sum + toNumber(row.quantity), 0)
}

export class WmsReservationService {
  async reserveInTransaction(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: InventoryReservationCreateInput,
    options: ReserveInTransactionOptions = {},
  ): Promise<ReserveInTransactionResult> {
    const result = await this.reserveIfNeededInTransaction(trx, ctx, input, options)
    if (!result) throw new CrudHttpError(409, { error: 'reservation_demand_already_covered' })
    return result
  }

  /**
   * Takes a per (organization, source type, source id, variant) advisory lock before
   * building the idempotency key, so two concurrent reserve calls for the same order+variant
   * serialize even when they pick different warehouses; `requiredQuantity` then caps the
   * reservation to what committed reservations inside the lock still leave outstanding.
   * Returns null when other reservations already cover the demand.
   */
  async reserveIfNeededInTransaction(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: InventoryReservationCreateInput,
    options: ReserveInTransactionOptions = {},
  ): Promise<ReserveInTransactionResult | null> {
    const scope = resolveAuthorizedScope(ctx, input)
    return runInTransaction(trx, async (innerTrx) => {
      const warehouse = await requireScopedWarehouse(innerTrx, ctx, input.warehouseId, scope)
      await innerTrx.execute(RESERVATION_DEMAND_LOCK_SQL, [reservationDemandLockKey(scope, input)])
      const { lotId: targetLotIdInput, serialNumber: targetSerialNumberInput, ...untargetedInput } = input
      const targetLotId = targetLotIdInput?.trim().toLowerCase() ?? ''
      const targetSerialNumber = targetSerialNumberInput?.trim() ?? ''
      const reservationIdempotencyKey = buildReservationIdempotencyKey({ ...input, holdId: options.holdId })
      const legacyKey = targetLotId || targetSerialNumber
        ? buildReservationIdempotencyKey({ ...untargetedInput, holdId: options.holdId })
        : null
      const replay = (existing: InventoryReservation): ReserveInTransactionResult => {
        const metadata = extractReservationMetadata(existing)
        const buckets = Array.isArray(metadata.allocatedBuckets)
          ? (metadata.allocatedBuckets as AllocationBucket[])
          : []
        return {
          reservationId: existing.id,
          allocatedBuckets: serializeAllocationBuckets(buckets),
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          warehouseId: input.warehouseId,
          catalogVariantId: input.catalogVariantId,
          quantity: input.quantity,
          reservationEntity: existing,
          touchedBalances: [],
          idempotentReplay: true,
        }
      }
      const findReplay = async () => {
        const reservation = await findExistingActiveReservationByIdempotencyKey(
          innerTrx,
          scope,
          reservationIdempotencyKey,
        )
        if (reservation || !legacyKey) return reservation
        const legacyReservation = await findExistingActiveReservationByIdempotencyKey(
          innerTrx,
          scope,
          legacyKey,
        )
        if (!legacyReservation) return null
        const { allocatedBuckets } = extractReservationMetadata(legacyReservation)
        const matchesTargets = Array.isArray(allocatedBuckets) && allocatedBuckets.length > 0 && allocatedBuckets.every(
          (bucket) => bucket && bucket.idempotencyKeyVersion === undefined &&
            (!targetLotId || bucket.lotId?.trim().toLowerCase() === targetLotId) &&
            (!targetSerialNumber || bucket.serialNumber?.trim() === targetSerialNumber),
        )
        return matchesTargets ? legacyReservation : null
      }
      let existingReservation = await findReplay()
      let lockedBalances: InventoryBalance[] | undefined
      if (!existingReservation && legacyKey) {
        lockedBalances = await listCandidateBalances(innerTrx, ctx, input, scope)
        existingReservation = await findReplay()
      }
      if (existingReservation) return replay(existingReservation)
      let effectiveQuantity = input.quantity
      if (typeof input.requiredQuantity === 'number') {
        const alreadyReserved = await loadActiveReservedQuantity(innerTrx, scope, input)
        const remainingDemand = Math.max(0, input.requiredQuantity - alreadyReserved)
        effectiveQuantity = Math.min(input.quantity, remainingDemand)
        if (effectiveQuantity <= 0.000001) return null
      }
      if (warehouse.isActive === false || !(await lockCatalogVariantForStockWrite(innerTrx, scope, input.catalogVariantId))) {
        throw new CrudHttpError(409, { error: 'insufficient_stock' })
      }
      const { strategy, prioritizeExpiry } = await resolveReservationStrategy(innerTrx, ctx, input, scope)
      const balances = lockedBalances ?? await listCandidateBalances(innerTrx, ctx, input, scope)
      const receiptMap = await loadReceivedAtByBucket(innerTrx, balances, scope)
      const now = new Date()
      const pickStrategy = prioritizeExpiry ? 'fefo' : strategy
      const ordered = sortBalancesForStrategy(
        balances.filter(
          (balance) => balanceHasEligibleLot(balance, now) && getAvailableQuantity(balance) > 0,
        ),
        pickStrategy,
        receiptMap,
      )
      // The writes run in a savepoint with its own identity map: when the insert loses the
      // active-key race on PostgreSQL, only the savepoint is rolled back, so the replay read
      // below runs in a live transaction and no half-applied balance change is left dirty.
      let written: { reservation: InventoryReservation; buckets: AllocationBucket[]; touchedBalances: InventoryBalance[] }
      try {
        written = await runInTransaction(
          innerTrx,
          async (writeTrx) => {
            let remaining = effectiveQuantity
            const buckets: AllocationBucket[] = []
            const touchedBalances: InventoryBalance[] = []
            for (const balance of ordered) {
              if (remaining <= 0) break
              const available = getAvailableQuantity(balance)
              if (available <= 0) continue
              const quantity = Math.min(available, remaining)
              const locationId = typeof balance.location === 'string' ? balance.location : balance.location.id
              const lotIdRaw = balance.lot ?? null
              const lotId = typeof lotIdRaw === 'string' ? lotIdRaw : lotIdRaw?.id ?? null
              const persistedBalance = await findScopedExactBalanceForUpdate(writeTrx, scope, {
                warehouseId: input.warehouseId,
                locationId,
                catalogVariantId: input.catalogVariantId,
                lotId: lotId ?? undefined,
                serialNumber: balance.serialNumber ?? undefined,
              })
              if (!persistedBalance) {
                throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
              }
              setNumeric(
                persistedBalance as unknown as Record<string, unknown>,
                'quantityReserved',
                toNumber(persistedBalance.quantityReserved) + quantity,
              )
              touchedBalances.push(persistedBalance)
              buckets.push({
                balanceId: persistedBalance.id,
                locationId,
                lotId,
                serialNumber: balance.serialNumber ?? null,
                quantity,
                idempotencyKeyVersion: 2,
              })
              remaining -= quantity
            }
            requireSufficientAvailability(remaining)
            const reservation = writeTrx.create(InventoryReservation, {
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              warehouse: writeTrx.getReference(Warehouse, input.warehouseId),
              catalogVariantId: input.catalogVariantId,
              lot: buckets.length === 1 && buckets[0].lotId ? writeTrx.getReference(InventoryLot, buckets[0].lotId) : null,
              serialNumber: buckets.length === 1 ? buckets[0].serialNumber : null,
              quantity: toNumericString(effectiveQuantity),
              sourceType: input.sourceType,
              sourceId: input.sourceId,
              expiresAt: input.expiresAt ?? null,
              status: 'active',
              idempotencyKey: reservationIdempotencyKey,
              metadata: {
                ...(input.metadata ?? {}),
                releaseOperations: {},
                allocatedBuckets: buckets,
                allocationState: 'reserved',
                strategy: pickStrategy,
              },
            })
            writeTrx.persist(reservation)
            await writeTrx.flush()
            return { reservation, buckets, touchedBalances }
          },
          { clear: true },
        )
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error
        const raced = await findExistingActiveReservationByIdempotencyKey(
          innerTrx,
          scope,
          reservationIdempotencyKey,
        )
        if (!raced) throw error
        return replay(raced)
      }
      return {
        reservationId: written.reservation.id,
        allocatedBuckets: serializeAllocationBuckets(written.buckets),
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        warehouseId: input.warehouseId,
        catalogVariantId: input.catalogVariantId,
        quantity: effectiveQuantity,
        reservationEntity: written.reservation,
        touchedBalances: written.touchedBalances,
        idempotentReplay: false,
      }
    })
  }

  async releaseInTransaction(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: InventoryReservationReleaseInput,
    options?: ReleaseInTransactionOptions,
  ): Promise<ReleaseInTransactionResult> {
    const scope = resolveAuthorizedScope(ctx, input)
    return runInTransaction(trx, async (innerTrx) => {
      const reservation = await requireReservation(innerTrx, ctx, input.reservationId, scope, true)
      if (options?.authorizeReservation) {
        await options.authorizeReservation(reservation)
      }
      if (options?.rejectSourceTypes?.includes(reservation.sourceType)) {
        throw new CrudHttpError(400, { error: 'checkout_reservation_is_system_only' })
      }
      const metadata = extractReservationMetadata(reservation)
      const operation = releaseOperation(ctx, input)
      const previous = operation && metadata.releaseOperations?.[operation.key]
      if (previous && previous !== operation?.signature) throw conflict('idempotency_key_conflict')
      if (previous || reservation.status !== 'active') {
        return {
          reservationId: reservation.id,
          warehouseId: typeof reservation.warehouse === 'string' ? reservation.warehouse : reservation.warehouse.id,
          catalogVariantId: reservation.catalogVariantId,
          quantity: previous && operation?.quantity ? operation.quantity : reservation.quantity,
          tenantId: reservation.tenantId,
          organizationId: reservation.organizationId,
          reservationEntity: reservation,
          touchedBalances: [],
          alreadyReleased: !previous,
          idempotentReplay: Boolean(previous),
        }
      }
      const reservationScope: Scope = { tenantId: reservation.tenantId, organizationId: reservation.organizationId }
      const allocationState = metadata.allocationState ?? 'reserved'
      /**
       * Re-reads allocation state from the row this lock just fetched, so a picker who
       * allocated the reservation after the caller last read its metadata (and before this
       * lock was taken) is caught here rather than having their picked stock released out
       * from under them.
       */
      if (input.rejectIfAllocated && allocationState === 'allocated') {
        throw new CrudHttpError(409, { error: 'invalid_reservation_state' })
      }
      const buckets = Array.isArray(metadata.allocatedBuckets) ? (metadata.allocatedBuckets as AllocationBucket[]) : []
      const reservationQuantity = toNumber(reservation.quantity)
      const releaseQuantity = input.quantity ?? reservationQuantity
      if (releaseQuantity > reservationQuantity + 0.000001) {
        throw new CrudHttpError(422, { error: 'invalid_release_quantity' })
      }
      const isPartial = releaseQuantity < reservationQuantity - 0.000001
      const touchedBalances: InventoryBalance[] = []
      const remainingBuckets: AllocationBucket[] = []
      let remainingToRelease = releaseQuantity
      /**
       * Trim the most recently added bucket first so the earliest (usually most preferred)
       * warehouse/lot allocation stays intact when this is a partial release.
       */
      for (let index = buckets.length - 1; index >= 0; index -= 1) {
        const bucket = buckets[index]
        const bucketRelease = remainingToRelease > 0 ? Math.min(bucket.quantity, remainingToRelease) : 0
        if (bucketRelease > 0) {
          const balance = await findReservationBucketBalance(
            innerTrx,
            ctx,
            reservationScope,
            reservation,
            bucket,
          )
          if (!balance) {
            if (await bucketBalanceExistsOutsideLookupScope(innerTrx, reservation.tenantId, bucket)) {
              throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
            }
          } else {
            if (allocationState === 'allocated') {
              enforceNonNegativeBalance(
                balance,
                'quantityAllocated',
                toNumber(balance.quantityAllocated) - bucketRelease,
                reservation.id,
                reservationScope,
              )
            } else {
              enforceNonNegativeBalance(
                balance,
                'quantityReserved',
                toNumber(balance.quantityReserved) - bucketRelease,
                reservation.id,
                reservationScope,
              )
            }
            touchedBalances.push(balance)
          }
          remainingToRelease -= bucketRelease
        }
        const keptQuantity = bucket.quantity - bucketRelease
        if (keptQuantity > 0.000001) {
          remainingBuckets.unshift({ ...bucket, quantity: keptQuantity })
        }
      }

      if (operation) {
        metadata.releaseOperations = { ...metadata.releaseOperations, [operation.key]: operation.signature }
      }
      if (isPartial) {
        reservation.quantity = toNumericString(reservationQuantity - releaseQuantity)
        reservation.metadata = {
          ...metadata,
          allocatedBuckets: remainingBuckets,
          lastTrimmedReason: input.reason,
          lastTrimmedAt: new Date().toISOString(),
        }
      } else {
        reservation.status = 'released'
        reservation.metadata = {
          ...metadata,
          releasedReason: input.reason,
          releasedAt: new Date().toISOString(),
        }
      }
      await innerTrx.flush()
      return {
        reservationId: reservation.id,
        warehouseId: typeof reservation.warehouse === 'string' ? reservation.warehouse : reservation.warehouse.id,
        catalogVariantId: reservation.catalogVariantId,
        quantity: isPartial ? toNumericString(releaseQuantity) : reservation.quantity,
        tenantId: reservation.tenantId,
        organizationId: reservation.organizationId,
        reservationEntity: reservation,
        touchedBalances,
        alreadyReleased: false,
      }
    })
  }

  /**
   * The checkout gate (§4.1, §4.1b). Locks the candidate warehouses, then every balance of the
   * call's variants (plus every active variant of a pooled product), re-derives sellable from the
   * locked rows, and either refuses the call (`ok: false`, nothing written) or allocates each line
   * across warehouses, primary first, through `reserveInTransaction` on the same transaction.
   * `exact` lines take a product pool first; `up_to_sellable` lines take what they leave (§4.1).
   * Each line's `reservationIds` are ordered by warehouse id. A line whose catalog variant is missing
   * or soft-deleted is a shortfall line with `sellable: 0` in either mode, never a raw 409.
   * Side effects are returned, never emitted: the caller runs `emitSideEffects` after its commit.
   */
  async reserveLinesForCheckout(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: ReserveLinesForCheckoutInput,
  ): Promise<ReserveLinesForCheckoutResult> {
    const scope = resolveAuthorizedScope(ctx, input.scope)
    return runInTransaction(trx, async (innerTrx) => {
      const { lines, sourceType, sourceId, holdId, expiresAt, warehouseIds } = input
      if (lines.length === 0) {
        return { ok: true as const, lines: [], sideEffects: {} }
      }
      const now = new Date()

      const { lineVariantIds, poolRows, rollups, lockVariantIds, activeWarehouseIds } = await lockGateWarehouses(
        innerTrx,
        ctx,
        scope,
        lines,
        warehouseIds,
      )
      const lockedBalances = await lockCandidateBalances(innerTrx, ctx, scope, lockVariantIds, activeWarehouseIds)
      const liveLineVariantIds = await lockLiveLineVariants(innerTrx, scope, lineVariantIds)
      const variantProfileRows = await loadVariantSafetyStockRows(innerTrx, scope, lockVariantIds)
      const sellable = computeSellableQuantities(
        { balances: aggregateAvailableByVariant(lockedBalances, now), profiles: [...variantProfileRows, ...poolRows] },
        { variantIds: lineVariantIds, productRollups: rollups },
      )
      const remainingProductBudget = new Map(sellable.perProductRollup)

      const shortfalls: ReserveLinesForCheckoutShortfallLine[] = []
      const toHold: Array<{ line: ReserveLinesForCheckoutLineInput; heldQuantity: number; sellableForLine: number }> = []
      const budgetOrder = [
        ...lines.filter((line) => line.mode === 'exact'),
        ...lines.filter((line) => line.mode === 'up_to_sellable'),
      ]
      for (const line of budgetOrder) {
        if (!liveLineVariantIds.has(line.catalogVariantId)) {
          shortfalls.push({ key: line.key, requested: line.quantity, sellable: 0 })
          continue
        }
        const variantSellable = sellable.perVariant.get(line.catalogVariantId) ?? 0
        const productBudget = remainingProductBudget.get(line.catalogProductId)
        const sellableForLine = roundQuantity(
          productBudget === undefined ? variantSellable : Math.min(variantSellable, productBudget),
        )
        if (line.mode === 'exact' && line.quantity > sellableForLine + QUANTITY_EPSILON) {
          shortfalls.push({ key: line.key, requested: line.quantity, sellable: sellableForLine })
          continue
        }
        const heldQuantity = line.mode === 'exact' ? line.quantity : roundQuantity(Math.min(line.quantity, sellableForLine))
        toHold.push({ line, heldQuantity, sellableForLine })
        if (productBudget !== undefined) {
          remainingProductBudget.set(line.catalogProductId, Math.max(0, productBudget - heldQuantity))
        }
      }
      if (shortfalls.length > 0) {
        return { ok: false as const, lines: shortfalls }
      }

      const primaryWarehouseId = await resolvePrimaryWarehouseId(innerTrx, scope)
      const resultLines: ReserveLinesForCheckoutLineResult[] = []
      const reservations: NonNullable<WmsSideEffects['reservations']> = []
      const balances: NonNullable<WmsSideEffects['balances']> = []

      for (const { line, heldQuantity, sellableForLine } of toHold) {
        if (heldQuantity <= QUANTITY_EPSILON) {
          resultLines.push({ key: line.key, sellable: sellableForLine, heldQuantity: 0, reservationIds: [] })
          continue
        }
        const warehouseBuckets = sortWarehouseAvailabilityForReservation(
          warehouseAvailabilityForVariant(lockedBalances, now, line.catalogVariantId),
          primaryWarehouseId,
        )
        let remaining = heldQuantity
        const heldRows: Array<{ warehouseId: string; reservationId: string }> = []
        for (const bucket of warehouseBuckets) {
          if (remaining <= QUANTITY_EPSILON) break
          const take = roundQuantity(Math.min(bucket.available, remaining))
          if (take <= 0) continue
          const bucketResult = await this.reserveInTransaction(innerTrx, ctx, {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            warehouseId: bucket.warehouseId,
            catalogVariantId: line.catalogVariantId,
            quantity: take,
            sourceType,
            sourceId,
            expiresAt: expiresAt ?? undefined,
          }, { holdId })
          heldRows.push({ warehouseId: bucket.warehouseId, reservationId: bucketResult.reservationId })
          if (!bucketResult.idempotentReplay) {
            reservations.push({ entity: bucketResult.reservationEntity, action: 'created' })
            for (const balance of bucketResult.touchedBalances) balances.push({ entity: balance, action: 'updated' })
          }
          remaining = roundQuantity(remaining - take)
        }
        if (remaining > QUANTITY_EPSILON) {
          throw new CrudHttpError(409, { error: 'insufficient_stock' })
        }
        const reservationIds = heldRows
          .sort((left, right) => compareIds(left.warehouseId, right.warehouseId))
          .map((row) => row.reservationId)
        resultLines.push({ key: line.key, sellable: sellableForLine, heldQuantity, reservationIds })
      }

      return { ok: true as const, lines: resultLines, sideEffects: { reservations, balances } }
    })
  }

  /**
   * Converts one active `'checkout'` row of a hold into an `order` row in place (§4.1 "Commit", §4.4):
   * `source_type`, `source_id` and the idempotency key are rewritten and `expires_at` is cleared, so the
   * stock is never unheld. Locks in the global order: the row's warehouse, the order demand lock of its
   * variant (both re-entrant when `commit` already took them), the row, then the covering rows (the
   * order's other active rows of the variant, across warehouses, not themselves converted from
   * checkout). Covering quantity is claimed row by row on the covering row's metadata, so two checkout
   * rows of one order never spend the same cover. A fully covered row is released; a partly covered row
   * is shrunk newest bucket first, then converted. A row that is missing, not active, not `'checkout'`
   * or owned by another source is `not_convertible` and left untouched.
   */
  async convertInTransaction(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: ConvertInTransactionInput,
  ): Promise<ConvertInTransactionResult> {
    const scope = resolveAuthorizedScope(ctx, input)
    return runInTransaction(trx, async (innerTrx) => {
      const missing: ConvertInTransactionResult = {
        reservationId: input.reservationId,
        reservationEntity: null,
        outcome: 'not_convertible',
        reason: 'missing',
        touchedBalances: [],
      }
      const [located] = await innerTrx.execute<Array<{ warehouse_id: string; catalog_variant_id: string }>>(
        `select warehouse_id, catalog_variant_id from wms_inventory_reservations
         where id = ? and tenant_id = ? and organization_id = ? and deleted_at is null`,
        [input.reservationId, scope.tenantId, scope.organizationId],
      )
      if (!located) return missing
      await lockWarehouseRow(innerTrx, scope, located.warehouse_id)
      await innerTrx.execute(RESERVATION_DEMAND_LOCK_SQL, [
        reservationDemandLockKey(scope, {
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          catalogVariantId: located.catalog_variant_id,
        }),
      ])
      const reservation = await findOneWithDecryption(
        innerTrx,
        InventoryReservation,
        { id: input.reservationId, ...scopePredicate(scope), deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        scope,
      )
      if (!reservation) return missing
      const notConvertible = (reason: ConvertNotConvertibleReason): ConvertInTransactionResult => ({
        reservationId: reservation.id,
        reservationEntity: reservation,
        outcome: 'not_convertible',
        reason,
        touchedBalances: [],
      })
      if (
        reservation.status === 'active' &&
        reservation.sourceType === input.sourceType &&
        reservation.sourceId === input.sourceId
      ) {
        return { reservationId: reservation.id, reservationEntity: reservation, outcome: 'already_converted', touchedBalances: [] }
      }
      if (reservation.status !== 'active') return notConvertible('not_active')
      if (reservation.sourceType !== 'checkout') return notConvertible('not_checkout')
      if (input.expectedSourceId && reservation.sourceId !== input.expectedSourceId) return notConvertible('source_mismatch')

      const covering = await findWithDecryption(
        innerTrx,
        InventoryReservation,
        {
          ...scopePredicate(scope),
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          catalogVariantId: reservation.catalogVariantId,
          status: 'active',
          deletedAt: null,
          id: { $ne: reservation.id },
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { createdAt: 'asc', id: 'asc' }, refresh: true },
        scope,
      )
      const independentCovering = covering
        .filter((row) => extractReservationMetadata(row).convertedFromCheckout !== true)
        .sort(compareCreatedAtThenId)
      const heldQuantity = toNumber(reservation.quantity)
      let remainingNeed = heldQuantity
      let coveredQuantity = 0
      for (const row of independentCovering) {
        if (remainingNeed <= QUANTITY_EPSILON) break
        const rowMetadata = extractReservationMetadata(row)
        const alreadyClaimed = toNumber(rowMetadata.coverageClaimedForOrderConversion)
        const claimable = roundQuantity(toNumber(row.quantity) - alreadyClaimed)
        if (claimable <= QUANTITY_EPSILON) continue
        const claim = roundQuantity(Math.min(claimable, remainingNeed))
        row.metadata = { ...rowMetadata, coverageClaimedForOrderConversion: roundQuantity(alreadyClaimed + claim) }
        coveredQuantity = roundQuantity(coveredQuantity + claim)
        remainingNeed = roundQuantity(remainingNeed - claim)
      }
      if (coveredQuantity > QUANTITY_EPSILON) await innerTrx.flush()

      if (coveredQuantity > QUANTITY_EPSILON && coveredQuantity >= heldQuantity - QUANTITY_EPSILON) {
        const released = await this.releaseInTransaction(innerTrx, ctx, {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          reservationId: reservation.id,
          reason: COVERED_RELEASE_REASON,
        })
        return {
          reservationId: reservation.id,
          reservationEntity: released.reservationEntity,
          outcome: 'covered_released',
          touchedBalances: released.touchedBalances,
          releasedQuantity: released.quantity,
        }
      }

      let converted = reservation
      let touchedBalances: InventoryBalance[] = []
      let releasedQuantity: string | undefined
      if (coveredQuantity > QUANTITY_EPSILON) {
        const shrunk = await this.releaseInTransaction(innerTrx, ctx, {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          reservationId: reservation.id,
          reason: COVERED_RELEASE_REASON,
          quantity: coveredQuantity,
        })
        touchedBalances = shrunk.touchedBalances
        releasedQuantity = shrunk.quantity
        converted =
          (await findOneWithDecryption(
            innerTrx,
            InventoryReservation,
            { id: reservation.id, ...scopePredicate(scope), deletedAt: null },
            { refresh: true },
            scope,
          )) ?? reservation
      }

      const baseKey = buildReservationIdempotencyKey({
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        catalogVariantId: converted.catalogVariantId,
        warehouseId: warehouseIdOf(converted),
        quantity: toNumber(converted.quantity),
        holdId: input.holdId,
      })
      const keyOwner = await findExistingActiveReservationByIdempotencyKey(innerTrx, scope, baseKey)
      converted.sourceType = input.sourceType
      converted.sourceId = input.sourceId
      converted.expiresAt = null
      converted.metadata = { ...extractReservationMetadata(converted), convertedFromCheckout: true }
      converted.idempotencyKey = keyOwner && keyOwner.id !== converted.id ? `${baseKey}|converted|${converted.id}` : baseKey
      await innerTrx.flush()
      return {
        reservationId: converted.id,
        reservationEntity: converted,
        outcome: 'converted',
        touchedBalances,
        ...(releasedQuantity !== undefined ? { releasedQuantity } : {}),
      }
    })
  }

  /**
   * @internal — availability's commit only; not part of the frozen contract.
   * Takes, on the caller's transaction, the locks a commit needs before it touches any reservation or
   * balance row (§4.1b "Deadlocks"): the gate's candidate warehouse rows by id, then the order demand
   * lock of every line variant in variant id order (the lock the order's automation reserve takes).
   * Returns the order's active `order` quantity per variant, read under those locks. The locks last
   * until the caller's transaction ends.
   */
  async lockOrderDemandInTransaction(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: LockOrderDemandInput,
  ): Promise<Map<string, number>> {
    const scope = resolveAuthorizedScope(ctx, input.scope)
    const heldByVariant = new Map<string, number>()
    if (input.lines.length === 0) return heldByVariant
    await lockGateWarehouses(trx, ctx, scope, input.lines, input.warehouseIds)
    const variantIds = Array.from(new Set(input.lines.map((line) => line.catalogVariantId))).sort(compareIds)
    for (const catalogVariantId of variantIds) {
      await trx.execute(RESERVATION_DEMAND_LOCK_SQL, [
        reservationDemandLockKey(scope, { sourceType: 'order', sourceId: input.orderId, catalogVariantId }),
      ])
    }
    for (const catalogVariantId of variantIds) {
      const held = await loadActiveReservedQuantity(trx, scope, {
        sourceType: 'order',
        sourceId: input.orderId,
        catalogVariantId,
      })
      heldByVariant.set(catalogVariantId, roundQuantity(held))
    }
    return heldByVariant
  }

  /**
   * @internal — availability's commit recovery and drift check only; not part of the frozen contract.
   * The rows of `ids` in the input scope, in the order of `ids`. Reads without a lock.
   */
  async findReservationsByIds(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: Scope & { ids: string[] },
  ): Promise<InventoryReservation[]> {
    const scope = resolveAuthorizedScope(ctx, input)
    if (input.ids.length === 0) return []
    const rows = await findWithDecryption(
      trx,
      InventoryReservation,
      { id: { $in: input.ids }, ...scopePredicate(scope), deletedAt: null },
      undefined,
      scope,
    )
    const position = new Map(input.ids.map((id, index) => [id, index]))
    return [...rows].sort(
      (left, right) => (position.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (position.get(right.id) ?? Number.MAX_SAFE_INTEGER),
    )
  }

  /**
   * @internal — availability's drift check (b) only; not part of the frozen contract.
   * One page of the tenant's active rows of a source type created before `createdBefore`, across
   * organizations, ordered by id after `cursor`. Tenant-wide by its `tenant_id` filter: each row
   * carries its own organization, and the caller builds that row's scope before it writes.
   */
  async listActiveReservationsBySourceType(
    trx: EntityManager,
    input: { tenantId: string; sourceType: string; createdBefore: Date; cursor?: string | null; limit: number },
  ): Promise<InventoryReservation[]> {
    const where: FilterQuery<InventoryReservation> = {
      tenantId: input.tenantId,
      sourceType: input.sourceType as InventoryReservationSourceType,
      status: 'active',
      createdAt: { $lt: input.createdBefore },
      deletedAt: null,
      ...(input.cursor ? { id: { $gt: input.cursor } } : {}),
    }
    return findWithDecryption(
      trx,
      InventoryReservation,
      where,
      { orderBy: { id: 'asc' }, limit: input.limit },
      { tenantId: input.tenantId },
    )
  }

  /**
   * Post-commit work of a service write (A19, D-R5-AV8): the CRUD side effects of every touched
   * reservation and balance (the balance one invalidates the availability cache),
   * `wms.inventory.reserved` per created row, `wms.inventory.released` per released row, and one
   * low-stock check per touched variant. It runs after the owning transaction committed, so a
   * failure is reported and never thrown.
   */
  async emitSideEffects(ctx: CommandRuntimeContext, sideEffects: WmsSideEffects): Promise<void> {
    const reservations = sideEffects.reservations ?? []
    const balances = sideEffects.balances ?? []
    const released = sideEffects.released ?? []
    let dataEngine: DataEngine | null = null
    try {
      dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    } catch {
      dataEngine = null
    }
    if (dataEngine) {
      for (const { entity, action } of reservations) {
        try {
          await emitCrudSideEffects({
            dataEngine,
            action,
            entity,
            identifiers: { id: entity.id, organizationId: entity.organizationId, tenantId: entity.tenantId },
            indexer: inventoryReservationCrudIndexer,
            events: inventoryReservationCrudEvents,
          })
        } catch (err) {
          reportSideEffectFailure(err, { reservationId: entity.id, step: 'reservation_crud' })
        }
      }
      for (const { entity, action } of balances) {
        try {
          await emitCrudSideEffects({
            dataEngine,
            action,
            entity,
            identifiers: { id: entity.id, organizationId: entity.organizationId, tenantId: entity.tenantId },
            indexer: inventoryBalanceCrudIndexer,
            events: inventoryBalanceCrudEvents,
          })
        } catch (err) {
          reportSideEffectFailure(err, { balanceId: entity.id, step: 'balance_crud' })
        }
      }
      try {
        await flushCrudSideEffects(dataEngine)
      } catch (err) {
        reportSideEffectFailure(err, { step: 'crud_flush' })
      }
    }

    const lowStockTargets = new Map<string, { scope: Scope; catalogVariantId: string }>()
    const touchVariant = (scope: Scope, catalogVariantId: string) => {
      lowStockTargets.set(`${scope.tenantId}:${scope.organizationId}:${catalogVariantId}`, { scope, catalogVariantId })
    }

    for (const { entity, action } of reservations) {
      if (action !== 'created') continue
      const scope: Scope = { tenantId: entity.tenantId, organizationId: entity.organizationId }
      try {
        await emitWmsEvent('wms.inventory.reserved', {
          id: entity.id,
          reservationId: entity.id,
          warehouseId: warehouseIdOf(entity),
          catalogVariantId: entity.catalogVariantId,
          quantity: entity.quantity,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        }, organizationEventScope(scope))
      } catch (err) {
        reportSideEffectFailure(err, { reservationId: entity.id, step: 'reserved_event' })
      }
      touchVariant(scope, entity.catalogVariantId)
    }

    for (const row of released) {
      const entity = reservations.find((candidate) => candidate.entity.id === row.reservationId)?.entity
      try {
        const scope: Scope = entity
          ? { tenantId: entity.tenantId, organizationId: entity.organizationId }
          : resolveScope(ctx, { tenantId: ctx.tenantId ?? null })
        await emitWmsEvent('wms.inventory.released', {
          id: row.reservationId,
          reservationId: row.reservationId,
          warehouseId: row.warehouseId,
          catalogVariantId: row.catalogVariantId,
          quantity: row.quantity,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        }, organizationEventScope(scope))
        touchVariant(scope, row.catalogVariantId)
      } catch (err) {
        reportSideEffectFailure(err, { reservationId: row.reservationId, step: 'released_event' })
      }
    }

    for (const { scope, catalogVariantId } of lowStockTargets.values()) {
      try {
        const em = (ctx.container.resolve('em') as EntityManager).fork()
        await emitLowStockEventSafely(em, ctx, scope, catalogVariantId)
      } catch (err) {
        reportSideEffectFailure(err, { catalogVariantId, step: 'low_stock' })
      }
    }
  }
}
