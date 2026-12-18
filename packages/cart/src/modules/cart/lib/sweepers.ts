import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { Cart, CartMergeLog } from '../data/entities'
import { emitCartEvent } from '../events'
import { isCartLineMutationLockTimeoutError, withCartLineMutationLock } from './lineMutationLock'
import { DAY_MS, PURGE_RETENTION_DAYS, resolveCartInactivityWindowMs } from './sweepConfig'

const logger = createLogger('cart')

// The active-cart backlog grows with the tenant, so every sweep walks it in pages instead of
// loading every matching row into memory at once. Mirrors
// warranty_claims/workers/sla-escalation-sweep.ts's own SWEEP_PAGE_SIZE.
const SWEEP_PAGE_SIZE = 500
// Defensive circuit breaker: one tick must never loop forever even against a pathological
// backlog. 500 * 1000 rows is far beyond any real per-tenant tick.
const MAX_PAGES_PER_TICK = 1000

export type CartSweepScope = { tenantId: string }
export type CartSweepResult = { transitioned: number }

type CartLifecycleEventId = 'cart.cart.abandoned' | 'cart.cart.expired' | 'cart.cart.purged' | 'cart.lock.timed_out'

// Best-effort, same reasoning as every other background sweep in this codebase (e.g.
// warranty_claims' `logClaimSweepError`): the DB transition already committed by the time this
// runs, so a failed emit must not be treated as a failed sweep, nor re-thrown to retry a
// transition that already landed.
async function emitCartLifecycleEvent(
  eventId: CartLifecycleEventId,
  payload: Record<string, unknown>,
  scope: { tenantId: string; organizationId: string },
  workerLabel: string,
): Promise<void> {
  try {
    await emitCartEvent(eventId, payload, {
      persistent: true,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
  } catch (error) {
    logger.warn(`${workerLabel} failed to emit ${eventId}`, {
      cartId: payload.cartId,
      error: error instanceof Error ? error.message : error,
    })
  }
}

/**
 * §12 `mark-abandoned-carts` (every 15 min): `kind = 'basket' AND status = 'active' AND
 * lastActivityAt < now() - inactivityWindow` → `status = 'abandoned'`, `resolvedAt = now()`.
 * Baskets only — a proposal is never abandoned by inactivity (§7a.1, §9).
 *
 * No cursor needed: each page's `nativeUpdate` flips every selected row's `status` away from
 * `'active'`, so the identical next `find` call naturally excludes them and returns the next
 * batch — there is nothing left for a page to re-select.
 */
export async function sweepAbandonedCarts(
  em: EntityManager,
  scope: CartSweepScope,
  now: Date = new Date(),
): Promise<CartSweepResult> {
  const cutoff = new Date(now.getTime() - resolveCartInactivityWindowMs())
  let transitioned = 0

  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const candidates = await findWithDecryption(
      em,
      Cart,
      { tenantId: scope.tenantId, kind: 'basket' as const, status: 'active' as const, lastActivityAt: { $lt: cutoff } },
      { limit: SWEEP_PAGE_SIZE, orderBy: { id: 'ASC' } },
      { tenantId: scope.tenantId },
    )
    if (!candidates.length) break

    const ids = candidates.map((cart) => cart.id)
    const affected = await em.nativeUpdate(
      Cart,
      { id: { $in: ids }, tenantId: scope.tenantId, kind: 'basket', status: 'active' },
      { status: 'abandoned', resolvedAt: now, updatedAt: now },
    )
    if (affected === 0) break

    // Emit events for the rows THIS update actually transitioned, not every pre-fetched
    // candidate: a racing tick on the same tenant can flip some of these ids away from
    // `'active'` between the `find` above and this `nativeUpdate`, and looping over
    // `candidates` would still fire `cart.cart.abandoned` for ids this call never touched —
    // a duplicate-event bug a concurrent-tick test caught in review. `resolvedAt: now` is
    // this call's own transition marker, so re-selecting on it identifies exactly the rows
    // this `nativeUpdate` matched.
    const transitionedCarts = await findWithDecryption(
      em,
      Cart,
      { id: { $in: ids }, tenantId: scope.tenantId, kind: 'basket', status: 'abandoned', resolvedAt: now },
      {},
      { tenantId: scope.tenantId },
    )
    for (const cart of transitionedCarts) {
      await emitCartLifecycleEvent(
        'cart.cart.abandoned',
        { cartId: cart.id },
        { tenantId: cart.tenantId, organizationId: cart.organizationId },
        'cart:mark-abandoned',
      )
    }
    transitioned += affected
    if (candidates.length < SWEEP_PAGE_SIZE) break
  }

  return { transitioned }
}

/**
 * §12 `expire-carts` (hourly): `kind = 'basket' AND status IN ('active','abandoned','locked')
 * AND expiresAt < now()` → `status = 'expired'`, `resolvedAt = now()`.
 *
 * The spec's §12 prose also says this sweep "releases promotion code reservations" — skipped
 * here on purpose. Per-cart promotion code reservations do not exist in this worktree yet
 * (promotions-cart integration is Phase 7); flagged in NOTIFY.md rather than stubbed.
 */
export async function sweepExpiredCarts(
  em: EntityManager,
  scope: CartSweepScope,
  now: Date = new Date(),
): Promise<CartSweepResult> {
  let transitioned = 0

  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const candidates = await findWithDecryption(
      em,
      Cart,
      {
        tenantId: scope.tenantId,
        kind: 'basket' as const,
        status: { $in: ['active', 'abandoned', 'locked'] as const },
        expiresAt: { $lt: now },
      },
      { limit: SWEEP_PAGE_SIZE, orderBy: { id: 'ASC' } },
      { tenantId: scope.tenantId },
    )
    if (!candidates.length) break

    const ids = candidates.map((cart) => cart.id)
    const affected = await em.nativeUpdate(
      Cart,
      {
        id: { $in: ids },
        tenantId: scope.tenantId,
        kind: 'basket',
        status: { $in: ['active', 'abandoned', 'locked'] },
      },
      { status: 'expired', resolvedAt: now, updatedAt: now },
    )
    if (affected === 0) break

    // Same reasoning as `sweepAbandonedCarts` above — re-select on this call's own
    // `resolvedAt: now` marker so a racing tick's already-transitioned rows don't get a
    // duplicate `cart.cart.expired` event.
    const transitionedCarts = await findWithDecryption(
      em,
      Cart,
      { id: { $in: ids }, tenantId: scope.tenantId, kind: 'basket', status: 'expired', resolvedAt: now },
      {},
      { tenantId: scope.tenantId },
    )
    for (const cart of transitionedCarts) {
      await emitCartLifecycleEvent(
        'cart.cart.expired',
        { cartId: cart.id },
        { tenantId: cart.tenantId, organizationId: cart.organizationId },
        'cart:expire',
      )
    }
    transitioned += affected
    if (candidates.length < SWEEP_PAGE_SIZE) break
  }

  return { transitioned }
}

/**
 * §12 `release-stale-locks` (every 5 min): `status = 'locked' AND lockExpiresAt < now()` →
 * `status = 'active'`, clearing every lock column. No `kind` filter: a proposal is never
 * locked, so it never matches regardless.
 *
 * Rev 10.1 (D-R5-CA11): each cart is released under its cart lock (§8.1) after re-reading
 * `lock_expires_at`, so a sweep and an extend serialize: an extend that wins moves the expiry
 * and the sweep skips the row. A cart whose lock is busy is skipped without waiting; the next
 * tick retries it. `cart.lock.timed_out` is emitted once per released cart, after its commit. A
 * cart that fails is logged and reported, and the sweep moves on to the next one.
 */
export async function releaseStaleCartLocks(
  em: EntityManager,
  scope: CartSweepScope,
  now: Date = new Date(),
): Promise<CartSweepResult> {
  let transitioned = 0
  let failed = 0
  let cursor: string | null = null

  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const candidates: Cart[] = await findWithDecryption(
      em,
      Cart,
      {
        tenantId: scope.tenantId,
        status: 'locked' as const,
        lockExpiresAt: { $lt: now },
        ...(cursor ? { id: { $gt: cursor } } : {}),
      },
      { limit: SWEEP_PAGE_SIZE, orderBy: { id: 'ASC' } },
      { tenantId: scope.tenantId },
    )
    if (!candidates.length) break

    for (const cart of candidates) {
      try {
        if (await releaseStaleCartLock(em, cart, now)) transitioned += 1
      } catch (error) {
        failed += 1
        logger.error('cart:release-stale-locks could not release a cart lock', { cartId: cart.id, err: error })
        reportTelemetryError(error, { module: 'cart', code: 'cart.release_stale_lock_failed' })
      }
    }

    cursor = candidates[candidates.length - 1].id
    if (candidates.length < SWEEP_PAGE_SIZE) break
  }

  if (failed > 0 && transitioned === 0) {
    throw new Error(`[internal] cart:release-stale-locks failed for every one of ${failed} stale cart lock(s)`)
  }
  return { transitioned }
}

async function releaseStaleCartLock(em: EntityManager, cart: Cart, now: Date): Promise<boolean> {
  let releasedSessionId: string | null | undefined
  try {
    await withCartLineMutationLock(
      em,
      cart.id,
      [
        async () => {
          if (!(await em.refresh(cart))) return
          if (cart.status !== 'locked' || !cart.lockExpiresAt || cart.lockExpiresAt >= now) return
          const checkoutSessionId = cart.checkoutSessionId ?? null
          const affected = await em.nativeUpdate(
            Cart,
            {
              id: cart.id,
              tenantId: cart.tenantId,
              organizationId: cart.organizationId,
              status: 'locked',
              checkoutSessionId,
              checkoutAttempt: cart.checkoutAttempt ?? null,
              lockExpiresAt: { $lt: now },
            },
            {
              status: 'active',
              lockedAt: null,
              lockExpiresAt: null,
              checkoutSessionId: null,
              checkoutAttempt: null,
              lockPurpose: null,
              updatedAt: now,
            },
          )
          if (affected > 0) releasedSessionId = checkoutSessionId
        },
      ],
      'cart.release-stale-locks',
      0,
    )
  } catch (error) {
    if (isCartLineMutationLockTimeoutError(error)) return false
    throw error
  }
  if (releasedSessionId === undefined) return false

  await emitCartLifecycleEvent(
    'cart.lock.timed_out',
    { cartId: cart.id, tenantId: cart.tenantId, organizationId: cart.organizationId, checkoutSessionId: releasedSessionId },
    { tenantId: cart.tenantId, organizationId: cart.organizationId },
    'cart:release-stale-locks',
  )
  return true
}

type PurgeCursor = { resolvedAt: Date; id: string } | null

// Keyset rather than "loop until empty": unlike the other three sweeps, a row this sweep skips
// (because `CartMergeLog` still references it) never leaves the candidate set on its own, so a
// cursor-less re-run of the same WHERE could loop on the same excluded rows forever instead of
// reaching the rest of the backlog. Mirrors
// warranty_claims/workers/sla-escalation-sweep.ts's `pageWhere`.
function purgePageWhere(base: FilterQuery<Cart>, cursor: PurgeCursor): FilterQuery<Cart> {
  if (!cursor) return base
  return {
    $and: [
      base,
      {
        $or: [{ resolvedAt: { $gt: cursor.resolvedAt } }, { resolvedAt: cursor.resolvedAt, id: { $gt: cursor.id } }],
      },
    ],
  } as FilterQuery<Cart>
}

/**
 * §12 `purge-expired-carts` (daily): `kind = 'basket' AND resolvedAt IS NOT NULL AND
 * resolvedAt < now() - 90 days`, excluding any cart `CartMergeLog` still names as its
 * `sourceCartId`/`targetCartId`/`proposalCartId` → hard-delete the `Cart` row.
 * `CartLine`/`CartPromotionApplication`/`CartIdempotencyKey` cascade automatically
 * (`deleteRule: 'cascade'` on `cart_id`); `CartMergeLog`'s own cart FKs are
 * `deleteRule: 'restrict'`, which is exactly why a still-referenced cart is filtered out up
 * front rather than left to a failing `DELETE`.
 *
 * A two-step fetch-then-filter against `CartMergeLog` rather than a single `NOT EXISTS` query —
 * `CartMergeLog` won't even have rows until Phase 7/merge ships, so this is not worth fighting
 * the ORM's query builder for.
 */
export async function purgeExpiredCarts(
  em: EntityManager,
  scope: CartSweepScope,
  now: Date = new Date(),
): Promise<CartSweepResult> {
  const cutoff = new Date(now.getTime() - PURGE_RETENTION_DAYS * DAY_MS)
  const base: FilterQuery<Cart> = {
    tenantId: scope.tenantId,
    kind: 'basket' as const,
    resolvedAt: { $ne: null, $lt: cutoff },
  }

  let cursor: PurgeCursor = null
  let purged = 0

  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const candidates: Cart[] = await findWithDecryption<Cart>(
      em,
      Cart,
      purgePageWhere(base, cursor),
      { limit: SWEEP_PAGE_SIZE, orderBy: { resolvedAt: 'ASC', id: 'ASC' } },
      { tenantId: scope.tenantId },
    )
    if (!candidates.length) break

    const candidateIds = candidates.map((cart) => cart.id)
    const mergeLogRefs = await em.find(
      CartMergeLog,
      {
        tenantId: scope.tenantId,
        $or: [
          { sourceCartId: { $in: candidateIds } },
          { targetCartId: { $in: candidateIds } },
          { proposalCartId: { $in: candidateIds } },
        ],
      },
      { fields: ['sourceCartId', 'targetCartId', 'proposalCartId'] },
    )
    const excludedIds = new Set<string>()
    for (const ref of mergeLogRefs) {
      excludedIds.add(ref.sourceCartId)
      excludedIds.add(ref.targetCartId)
      if (ref.proposalCartId) excludedIds.add(ref.proposalCartId)
    }

    const purgeable = candidates.filter((cart) => !excludedIds.has(cart.id))
    if (purgeable.length) {
      // One `nativeDelete` per row rather than one batched call over the whole page: a
      // batched delete's `affected` count can't tell us WHICH of `purgeable`'s ids a racing
      // tick already deleted, and emitting `cart.cart.purged` for every pre-fetched candidate
      // regardless would fire a duplicate event for a cart the race partner already removed
      // (review finding — mirrors the abandon/expire sweeps' same race). A page tops out at
      // `SWEEP_PAGE_SIZE`, so the extra round trips stay bounded.
      for (const cart of purgeable) {
        const affected = await em.nativeDelete(Cart, { id: cart.id, tenantId: scope.tenantId })
        if (affected === 0) continue
        await emitCartLifecycleEvent(
          'cart.cart.purged',
          { cartId: cart.id, kind: cart.kind, proposedToCartId: cart.proposedToCartId ?? null },
          { tenantId: cart.tenantId, organizationId: cart.organizationId },
          'cart:purge-expired',
        )
        purged += 1
      }
    }

    const lastCandidate = candidates[candidates.length - 1]
    cursor = lastCandidate.resolvedAt ? { resolvedAt: lastCandidate.resolvedAt, id: lastCandidate.id } : cursor
    if (candidates.length < SWEEP_PAGE_SIZE) break
    if (!cursor) break
  }

  return { transitioned: purged }
}
