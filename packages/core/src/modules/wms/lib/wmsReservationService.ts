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
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { LockMode } from '@mikro-orm/core'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { emitWmsEvent } from '../events'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  Warehouse,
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
  resolveReservationStrategyFromProfile,
  sortBucketsForStrategy,
  type InventoryStrategyBucket,
} from './inventoryPolicy'
import { buildReservationIdempotencyKey } from './inventoryIdempotency'
import {
  ensureOrganizationScope,
  ensureTenantScope,
  getAvailableQuantity,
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
  lastTrimmedReason?: string
  lastTrimmedAt?: string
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
}

export type ReleaseInTransactionOptions = {
  /**
   * Source types the caller may not release. The public `wms.inventory.release` command passes
   * `['checkout']`: those rows belong to `availability`'s hold lifecycle, whose own paths pass no options.
   */
  rejectSourceTypes?: InventoryReservationSourceType[]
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

/** Locks the warehouse row for the same reason as `requireWarehouse` in commands/shared.ts: a reservation changes balances, and archiving a warehouse (configuration.ts) takes this same PESSIMISTIC_WRITE lock before checking for live stock, so the two serialize instead of racing. */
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
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  if (!warehouse) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
  ensureTenantScope(ctx, warehouse.tenantId)
  ensureOrganizationScope(ctx, warehouse.organizationId)
  return warehouse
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
    lock ? { lockMode: LockMode.PESSIMISTIC_WRITE } : undefined,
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
      populate: ['lot', 'location'],
      lockMode: LockMode.PESSIMISTIC_WRITE,
      orderBy: { createdAt: 'asc', id: 'asc' },
    },
    scope,
  )
  const reservable: InventoryBalance[] = []
  for (const balance of balances) {
    ensureTenantScope(ctx, balance.tenantId)
    ensureOrganizationScope(ctx, balance.organizationId)
    // Staging/dock are inbound holding locations — not pick/reserve candidates
    // (Phase 2: ASN receive must not reserve staging stock and block putaway).
    if (!isBalanceLocationReservable(balance)) continue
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
): Promise<InventoryStrategy> {
  const profile = await loadEffectiveProfileForVariant(em, ctx, input.catalogVariantId, scope)
  return resolveReservationStrategyFromProfile(profile, input.strategy)
}

function requireSufficientAvailability(remaining: number) {
  if (remaining > 0.000001) {
    throw new CrudHttpError(409, { error: 'insufficient_stock' })
  }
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
  ): Promise<ReserveInTransactionResult> {
    const result = await this.reserveIfNeededInTransaction(trx, ctx, input)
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
  ): Promise<ReserveInTransactionResult | null> {
    const scope = resolveAuthorizedScope(ctx, input)
    return runInTransaction(trx, async (innerTrx) => {
      await requireScopedWarehouse(innerTrx, ctx, input.warehouseId, scope)
      await innerTrx.execute(RESERVATION_DEMAND_LOCK_SQL, [reservationDemandLockKey(scope, input)])
      const { lotId: targetLotIdInput, serialNumber: targetSerialNumberInput, ...untargetedInput } = input
      const targetLotId = targetLotIdInput?.trim().toLowerCase() ?? ''
      const targetSerialNumber = targetSerialNumberInput?.trim() ?? ''
      const reservationIdempotencyKey = buildReservationIdempotencyKey(input)
      const legacyKey = targetLotId || targetSerialNumber ? buildReservationIdempotencyKey(untargetedInput) : null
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
      if (!(await lockCatalogVariantForStockWrite(innerTrx, scope, input.catalogVariantId))) {
        throw new CrudHttpError(409, { error: 'insufficient_stock' })
      }
      const strategy = await resolveReservationStrategy(innerTrx, ctx, input, scope)
      const balances = lockedBalances ?? await listCandidateBalances(innerTrx, ctx, input, scope)
      const receiptMap = await loadReceivedAtByBucket(innerTrx, balances, scope)
      const now = new Date()
      const ordered = sortBalancesForStrategy(
        balances.filter(
          (balance) => balanceHasEligibleLot(balance, now) && getAvailableQuantity(balance) > 0,
        ),
        strategy,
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
                allocatedBuckets: buckets,
                allocationState: 'reserved',
                strategy,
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
      if (options?.rejectSourceTypes?.includes(reservation.sourceType)) {
        throw new CrudHttpError(400, { error: 'checkout_reservation_is_system_only' })
      }
      // Checked inside the PESSIMISTIC_WRITE lock requireReservation just took: once the row is
      // no longer active its balances were already decremented by whichever caller won, so a
      // repeated or concurrent release changes nothing here.
      if (reservation.status !== 'active') {
        return {
          reservationId: reservation.id,
          warehouseId: typeof reservation.warehouse === 'string' ? reservation.warehouse : reservation.warehouse.id,
          catalogVariantId: reservation.catalogVariantId,
          quantity: reservation.quantity,
          tenantId: reservation.tenantId,
          organizationId: reservation.organizationId,
          reservationEntity: reservation,
          touchedBalances: [],
          alreadyReleased: true,
        }
      }
      const reservationScope: Scope = { tenantId: reservation.tenantId, organizationId: reservation.organizationId }
      const metadata = extractReservationMetadata(reservation)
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
}
