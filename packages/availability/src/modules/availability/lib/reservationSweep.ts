/**
 * The two background jobs of spec §10, one tick per tenant: the one-minute expiry sweep (A11) and
 * the hourly drift check between hold rows and their `wms` rows (A12). Every hold is handled in
 * its own transaction and its own try/catch, so one failing hold never stops the tenant's others.
 * Both reuse the `@internal` helpers of `lib/reservationCommands.ts`; `availability` never imports `wms`.
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AvailabilityReservation } from '../data/entities'
import {
  addConvertSideEffects,
  buildServiceCtx,
  emitSafely,
  emptySideEffects,
  hasSideEffects,
  heldLinesPayload,
  lockLines,
  releaseHoldRowsInTransaction,
  stockManagedLines,
  type ReservationScope,
  type Resolver,
  type WmsReservationRowLike,
  type WmsReservationServiceLike,
  type WmsScopedReservationRowLike,
} from './reservationCommands'

const logger = createLogger('availability').child({ component: 'reservation-sweep' })

const BATCH_SIZE = 200
const MAX_PAGES_PER_TICK = 1000
const EXPIRY_STATUS_REASON = 'ttl'
const DRIFT_STATUS_REASON = 'reconciled'
const MAX_RESERVATION_TTL_MS = 3600 * 1000
const COMMITTED_DRIFT_WINDOW_MS = 7 * 24 * 3600 * 1000

/** The release reason `wms` records on a checkout row that the order's own reservation already covered (§4.4). */
export const COVERED_BY_ORDER_RELEASE_REASON = 'covered_by_order_reservation'

type DriftCode =
  | 'availability.drift.active_wms_missing'
  | 'availability.drift.orphan_checkout_row'
  | 'availability.drift.committed_still_checkout'
  | 'availability.drift.committed_wms_released'

export type ExpireReservationsResult = { expiredCount: number; failedCount: number }

export type ReconcileReservationsResult = {
  releasedHolds: number
  orphanWmsReleased: number
  convertedHolds: number
  reportedCommittedHolds: number
  failedRepairs: number
}

function reportError(err: unknown, code: string, attributes: Record<string, string>): void {
  getTelemetryRuntime()?.reportError(err, { module: 'availability', code, attributes })
}

function resolveWmsService(container: Resolver): WmsReservationServiceLike | null {
  return tryResolve<WmsReservationServiceLike>(container, 'wmsReservationService') ?? null
}

/**
 * One hold: CAS `active → expired` (guarded by `expires_at < now`), then its `wms` rows in stored
 * order on the same transaction, then the post-commit work. A CAS that matches nothing means
 * `commit` or `release` won; only the CAS winner releases and emits (§5.3, R10).
 */
async function expireHold(
  container: Resolver,
  em: EntityManager,
  wmsService: WmsReservationServiceLike | null,
  hold: AvailabilityReservation,
  now: Date,
): Promise<boolean> {
  const scope: ReservationScope = { tenantId: hold.tenantId, organizationId: hold.organizationId }
  const serviceCtx = buildServiceCtx(container, scope, 'availability.expire')
  const sideEffects = emptySideEffects()
  const expired = await em.transactional(async (trx) => {
    const affected = await trx.nativeUpdate(
      AvailabilityReservation,
      { id: hold.id, tenantId: scope.tenantId, organizationId: scope.organizationId, status: 'active', expiresAt: { $lt: now } },
      { status: 'expired', statusReason: EXPIRY_STATUS_REASON, updatedAt: new Date() },
    )
    if (affected === 0) return false
    if (hold.wmsReservationIds.length === 0) return true
    if (!wmsService) {
      logger.warn('expired a hold whose wms rows stay held: wmsReservationService is not registered', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        holdId: hold.id,
        wmsReservationIds: hold.wmsReservationIds.length,
      })
      return true
    }
    await releaseHoldRowsInTransaction(trx, wmsService, serviceCtx, {
      scope,
      reservationIds: hold.wmsReservationIds,
      reason: EXPIRY_STATUS_REASON,
      sideEffects,
    })
    return true
  })
  if (!expired) return false

  if (wmsService && hasSideEffects(sideEffects)) await wmsService.emitSideEffects(serviceCtx, sideEffects)
  await emitSafely(
    'availability.reservation.expired',
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      reservationId: hold.id,
      sourceType: 'checkout',
      sourceId: hold.sourceId,
      lines: heldLinesPayload(hold.items),
      reason: EXPIRY_STATUS_REASON,
    },
    scope,
  )
  return true
}

/**
 * Expiry (§10, A11). Pages the tenant's `active` holds past `expires_at` 200 at a time by id, on the
 * partial index `(expires_at) WHERE status = 'active'`. The keyset never returns to a hold that
 * failed in this tick, so a poison hold is reported once per tick and retried on the next one.
 */
export async function expireAvailabilityReservations(
  container: Resolver,
  input: { tenantId: string },
  now: Date = new Date(),
): Promise<ExpireReservationsResult> {
  const em = (container.resolve('em') as EntityManager).fork()
  const wmsService = resolveWmsService(container)
  const result: ExpireReservationsResult = { expiredCount: 0, failedCount: 0 }
  let lastId: string | null = null

  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const holds: AvailabilityReservation[] = await findWithDecryption(
      em,
      AvailabilityReservation,
      {
        tenantId: input.tenantId,
        status: 'active',
        expiresAt: { $lt: now },
        ...(lastId ? { id: { $gt: lastId } } : {}),
      },
      { limit: BATCH_SIZE, orderBy: { id: 'asc' } },
      { tenantId: input.tenantId },
    )
    if (holds.length === 0) break

    for (const hold of holds) {
      try {
        if (await expireHold(container, em, wmsService, hold, now)) result.expiredCount += 1
      } catch (err) {
        result.failedCount += 1
        const attributes = { tenantId: hold.tenantId, organizationId: hold.organizationId, holdId: hold.id }
        logger.error('failed to expire a hold', { ...attributes, err })
        reportError(err, 'availability.reservation_expiry_failed', attributes)
      }
    }

    lastId = holds[holds.length - 1].id
    em.clear()
    if (holds.length < BATCH_SIZE) break
  }

  if (result.expiredCount > 0 || result.failedCount > 0) {
    logger.info('availability:expire-reservations tick', { tenantId: input.tenantId, ...result })
  }
  return result
}

function reportDrift(code: DriftCode, attributes: Record<string, string>): void {
  logger.warn('availability:reconcile-reservations found drift', { code, ...attributes })
  reportError(new Error(`[internal] availability drift: ${code}`), code, attributes)
}

type DriftTick = {
  container: Resolver
  em: EntityManager
  wmsService: WmsReservationServiceLike
  tenantId: string
  now: Date
  result: ReconcileReservationsResult
}

function holdScope(hold: { tenantId: string; organizationId: string }): ReservationScope {
  return { tenantId: hold.tenantId, organizationId: hold.organizationId }
}

/** Every repair runs in its own transaction; a failure is reported and the tick goes on (§10). */
async function runRepair(tick: DriftTick, attributes: Record<string, string>, repair: () => Promise<void>): Promise<void> {
  try {
    await repair()
  } catch (err) {
    tick.result.failedRepairs += 1
    logger.error('availability:reconcile-reservations repair failed', { ...attributes, err })
    reportError(err, 'availability.drift.repair_failed', attributes)
  }
}

/** The `wms` rows of one page of holds, read with one `findReservationsByIds` per organization. */
async function loadHoldRows(tick: DriftTick, holds: AvailabilityReservation[]): Promise<Map<string, WmsReservationRowLike>> {
  const idsByOrganization = new Map<string, string[]>()
  for (const hold of holds) {
    if (hold.wmsReservationIds.length === 0) continue
    const ids = idsByOrganization.get(hold.organizationId) ?? []
    ids.push(...hold.wmsReservationIds)
    idsByOrganization.set(hold.organizationId, ids)
  }
  const rowsById = new Map<string, WmsReservationRowLike>()
  for (const [organizationId, ids] of idsByOrganization) {
    const scope: ReservationScope = { tenantId: tick.tenantId, organizationId }
    const rows = await tick.wmsService.findReservationsByIds(tick.em, buildServiceCtx(tick.container, scope, 'availability.reconcile'), {
      ...scope,
      ids: Array.from(new Set(ids)),
    })
    for (const row of rows) rowsById.set(row.id, row)
  }
  return rowsById
}

/** Drift (a): CAS the hold `active → released` first, then its still-active rows, then the post-commit work. */
async function releaseDriftedHold(tick: DriftTick, hold: AvailabilityReservation, intactIds: string[]): Promise<void> {
  const scope = holdScope(hold)
  const serviceCtx = buildServiceCtx(tick.container, scope, 'availability.reconcile')
  const sideEffects = emptySideEffects()
  const released = await tick.em.transactional(async (trx) => {
    const affected = await trx.nativeUpdate(
      AvailabilityReservation,
      { id: hold.id, tenantId: scope.tenantId, organizationId: scope.organizationId, status: 'active' },
      { status: 'released', statusReason: DRIFT_STATUS_REASON, updatedAt: new Date() },
    )
    if (affected === 0) return false
    await releaseHoldRowsInTransaction(trx, tick.wmsService, serviceCtx, {
      scope,
      reservationIds: intactIds,
      reason: DRIFT_STATUS_REASON,
      sideEffects,
    })
    return true
  })
  if (!released) return

  tick.result.releasedHolds += 1
  reportDrift('availability.drift.active_wms_missing', { ...scope, holdId: hold.id })
  if (hasSideEffects(sideEffects)) await tick.wmsService.emitSideEffects(serviceCtx, sideEffects)
  await emitSafely(
    'availability.reservation.released',
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      reservationId: hold.id,
      sourceType: 'checkout',
      sourceId: hold.sourceId,
      lines: heldLinesPayload(hold.items),
      reason: DRIFT_STATUS_REASON,
    },
    scope,
  )
}

async function checkActiveHolds(tick: DriftTick): Promise<void> {
  let lastId: string | null = null
  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const holds: AvailabilityReservation[] = await findWithDecryption(
      tick.em,
      AvailabilityReservation,
      { tenantId: tick.tenantId, status: 'active', ...(lastId ? { id: { $gt: lastId } } : {}) },
      { limit: BATCH_SIZE, orderBy: { id: 'asc' } },
      { tenantId: tick.tenantId },
    )
    if (holds.length === 0) break
    const rowsById = await loadHoldRows(tick, holds)
    for (const hold of holds) {
      if (hold.wmsReservationIds.length === 0) continue
      const intactIds = hold.wmsReservationIds.filter((id) => rowsById.get(id)?.status === 'active')
      if (intactIds.length === hold.wmsReservationIds.length) continue
      await runRepair(tick, { ...holdScope(hold), holdId: hold.id }, () => releaseDriftedHold(tick, hold, intactIds))
    }
    lastId = holds[holds.length - 1].id
    tick.em.clear()
    if (holds.length < BATCH_SIZE) break
  }
}

/**
 * Drift (c), RL-38: one transaction per hold. The warehouse rows and every `'order'` demand lock of the
 * hold come first (the commit's lock order, §4.1b "Deadlocks"), then each still-checkout row is
 * converted in stored order. A `not_convertible` row is reported, never repaired.
 */
async function convertCommittedHold(tick: DriftTick, hold: AvailabilityReservation, orderId: string, checkoutIds: string[]): Promise<void> {
  const scope = holdScope(hold)
  const serviceCtx = buildServiceCtx(tick.container, scope, 'availability.reconcile')
  const lines = stockManagedLines(hold)
  const sideEffects = emptySideEffects()
  const notConvertible: Array<{ wmsReservationId: string; reason: string }> = []
  let convertedAny = false
  await tick.em.transactional(async (trx) => {
    if (lines.length > 0) {
      await tick.wmsService.lockOrderDemandInTransaction(trx, serviceCtx, {
        scope,
        orderId,
        lines: lockLines(lines),
        warehouseIds: hold.warehouseIds ?? null,
      })
    }
    for (const reservationId of checkoutIds) {
      const converted = await tick.wmsService.convertInTransaction(trx, serviceCtx, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        reservationId,
        sourceType: 'order',
        sourceId: orderId,
        expectedSourceId: hold.sourceId,
        holdId: hold.id,
      })
      if (converted.outcome === 'not_convertible') {
        notConvertible.push({ wmsReservationId: reservationId, reason: converted.reason ?? 'unknown' })
        continue
      }
      if (converted.outcome === 'converted' || converted.outcome === 'covered_released') convertedAny = true
      addConvertSideEffects(sideEffects, converted)
    }
  })

  if (hasSideEffects(sideEffects)) await tick.wmsService.emitSideEffects(serviceCtx, sideEffects)
  if (convertedAny) tick.result.convertedHolds += 1
  for (const row of notConvertible) {
    reportDrift('availability.drift.committed_still_checkout', { ...scope, holdId: hold.id, orderId, ...row })
  }
}

/** A row of a committed hold that the order lost: missing, or a checkout row released other than as covered by the order. */
function isLostCommittedRow(row: WmsReservationRowLike | undefined): boolean {
  if (!row) return true
  if (row.sourceType !== 'checkout' || row.status === 'active') return false
  return row.metadata?.releasedReason !== COVERED_BY_ORDER_RELEASE_REASON
}

/** Drift (c) and (d) over holds committed in the last 7 days, newest first (§10, RL-54). */
async function checkCommittedHolds(tick: DriftTick): Promise<void> {
  const since = new Date(tick.now.getTime() - COMMITTED_DRIFT_WINDOW_MS)
  let cursor: { updatedAt: Date; id: string } | null = null
  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const holds: AvailabilityReservation[] = await findWithDecryption(
      tick.em,
      AvailabilityReservation,
      {
        tenantId: tick.tenantId,
        status: 'committed',
        updatedAt: { $gte: since },
        ...(cursor
          ? { $or: [{ updatedAt: { $lt: cursor.updatedAt } }, { updatedAt: cursor.updatedAt, id: { $lt: cursor.id } }] }
          : {}),
      },
      { limit: BATCH_SIZE, orderBy: { updatedAt: 'desc', id: 'desc' } },
      { tenantId: tick.tenantId },
    )
    if (holds.length === 0) break
    const rowsById = await loadHoldRows(tick, holds)
    for (const hold of holds) {
      const orderId = hold.orderId
      if (!orderId || hold.wmsReservationIds.length === 0) continue
      const attributes = { ...holdScope(hold), holdId: hold.id, orderId }
      if (hold.wmsReservationIds.some((id) => isLostCommittedRow(rowsById.get(id)))) {
        tick.result.reportedCommittedHolds += 1
        reportDrift('availability.drift.committed_wms_released', attributes)
      }
      const checkoutIds = hold.wmsReservationIds.filter((id) => {
        const row = rowsById.get(id)
        return row?.status === 'active' && row.sourceType === 'checkout'
      })
      if (checkoutIds.length === 0) continue
      reportDrift('availability.drift.committed_still_checkout', attributes)
      await runRepair(tick, attributes, () => convertCommittedHold(tick, hold, orderId, checkoutIds))
    }
    const last = holds[holds.length - 1]
    cursor = { updatedAt: last.updatedAt, id: last.id }
    tick.em.clear()
    if (holds.length < BATCH_SIZE) break
  }
}

/** The `wms` ids that an `active` or `committed` hold of the rows' own sessions lists, one read per organization. */
async function loadOwnedRowIds(tick: DriftTick, rows: WmsScopedReservationRowLike[]): Promise<Set<string>> {
  const sessionsByOrganization = new Map<string, Set<string>>()
  for (const row of rows) {
    const sessions = sessionsByOrganization.get(row.organizationId) ?? new Set<string>()
    sessions.add(row.sourceId)
    sessionsByOrganization.set(row.organizationId, sessions)
  }
  const owned = new Set<string>()
  for (const [organizationId, sessions] of sessionsByOrganization) {
    const holds: AvailabilityReservation[] = await findWithDecryption(
      tick.em,
      AvailabilityReservation,
      {
        tenantId: tick.tenantId,
        organizationId,
        sourceType: 'checkout',
        sourceId: { $in: Array.from(sessions) },
        status: { $in: ['active', 'committed'] },
      },
      undefined,
      { tenantId: tick.tenantId, organizationId },
    )
    for (const hold of holds) for (const id of hold.wmsReservationIds) owned.add(id)
  }
  return owned
}

/** Drift (b): release the orphan row in its own transaction; the hold row, if any, is never touched. */
async function releaseOrphanRow(tick: DriftTick, row: WmsScopedReservationRowLike): Promise<void> {
  const scope = holdScope(row)
  const serviceCtx = buildServiceCtx(tick.container, scope, 'availability.reconcile')
  const sideEffects = emptySideEffects()
  await tick.em.transactional((trx) =>
    releaseHoldRowsInTransaction(trx, tick.wmsService, serviceCtx, {
      scope,
      reservationIds: [row.id],
      reason: DRIFT_STATUS_REASON,
      sideEffects,
    }),
  )
  if (sideEffects.released.length === 0) return
  tick.result.orphanWmsReleased += 1
  reportDrift('availability.drift.orphan_checkout_row', { ...scope, wmsReservationId: row.id })
  await tick.wmsService.emitSideEffects(serviceCtx, sideEffects)
}

async function releaseOrphanRows(tick: DriftTick): Promise<void> {
  const createdBefore = new Date(tick.now.getTime() - MAX_RESERVATION_TTL_MS)
  let cursor: string | null = null
  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const rows = await tick.wmsService.listActiveReservationsBySourceType(tick.em, {
      tenantId: tick.tenantId,
      sourceType: 'checkout',
      createdBefore,
      cursor,
      limit: BATCH_SIZE,
    })
    if (rows.length === 0) break
    const scopedRows = rows.filter((row) => row.tenantId === tick.tenantId)
    const owned = await loadOwnedRowIds(tick, scopedRows)
    for (const row of scopedRows) {
      if (owned.has(row.id)) continue
      await runRepair(tick, { ...holdScope(row), wmsReservationId: row.id }, () => releaseOrphanRow(tick, row))
    }
    cursor = rows[rows.length - 1].id
    tick.em.clear()
    if (rows.length < BATCH_SIZE) break
  }
}

/**
 * Drift check (§10, A12). `availability` cannot ask whether a checkout session still exists, so it only
 * checks that a hold and its `wms` rows agree: (a) an active hold with a released or missing row is
 * released, (b) an old checkout row that no active or committed hold of its session lists is released,
 * (c) a committed hold's still-checkout rows are converted, (d) a committed hold that lost a row is
 * reported. Each case is reported through telemetry; a non-zero count is a defect signal. Without a
 * `wms` service there is nothing to compare.
 */
export async function reconcileAvailabilityReservations(
  container: Resolver,
  input: { tenantId: string },
  now: Date = new Date(),
): Promise<ReconcileReservationsResult> {
  const result: ReconcileReservationsResult = {
    releasedHolds: 0,
    orphanWmsReleased: 0,
    convertedHolds: 0,
    reportedCommittedHolds: 0,
    failedRepairs: 0,
  }
  const wmsService = resolveWmsService(container)
  if (!wmsService) return result
  const tick: DriftTick = {
    container,
    em: (container.resolve('em') as EntityManager).fork(),
    wmsService,
    tenantId: input.tenantId,
    now,
    result,
  }
  await checkActiveHolds(tick)
  await checkCommittedHolds(tick)
  await releaseOrphanRows(tick)
  logger.info('availability:reconcile-reservations tick', { tenantId: input.tenantId, ...result })
  return result
}
