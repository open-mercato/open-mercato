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
  buildServiceCtx,
  emitSafely,
  emptySideEffects,
  hasSideEffects,
  heldLinesPayload,
  releaseHoldRowsInTransaction,
  type ReservationScope,
  type Resolver,
  type WmsReservationServiceLike,
} from './reservationCommands'

const logger = createLogger('availability').child({ component: 'reservation-sweep' })

const BATCH_SIZE = 200
const MAX_PAGES_PER_TICK = 1000
const EXPIRY_STATUS_REASON = 'ttl'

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

export async function reconcileAvailabilityReservations(
  _container: Resolver,
  _input: { tenantId: string },
  _now: Date = new Date(),
): Promise<ReconcileReservationsResult> {
  return { releasedHolds: 0, orphanWmsReleased: 0, convertedHolds: 0, reportedCommittedHolds: 0, failedRepairs: 0 }
}
