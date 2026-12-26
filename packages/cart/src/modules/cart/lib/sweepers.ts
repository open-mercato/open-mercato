import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { Cart, CartLine, CartMergeLog, CartPromotionApplication } from '../data/entities'
import { emitCartEvent } from '../events'
import { isCartLineMutationLockTimeoutError, withCartLineMutationLock } from './lineMutationLock'
import { DEFAULT_APPROVAL_EXPIRY_DAYS } from './approvalGate'
import type { CartApprovalService } from './approvalGate'
import { settleCartApproval, withdrawPendingCartApproval } from './approvalLifecycle'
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

type CartCodeReservationScope = { tenantId: string; organizationId: string }

/** The slice of promotions' `promotionCodeService` the cart sweeps and merge call; duck-typed, no promotions import. */
export type CartCodeServiceLike = {
  releaseCode(em: EntityManager, codeId: string, cartId: string, scope: CartCodeReservationScope): Promise<void>
}

export type CartSweepOptions = {
  /** Releases each transitioned basket's code reservations by `cartId`. Without it the sweep releases nothing. */
  codeService?: CartCodeServiceLike | null
  /** §9a.4: expiry and purge withdraw a basket's pending approval through it. Without it they withdraw nothing. */
  approvalService?: Pick<CartApprovalService, 'withdrawApproval'> | null
  /** §9a.5: the tenant's approval expiry; an `awaiting_approval_since` older than it plus 24 h is stale. Default 14. */
  approvalExpiryDays?: number
}

const AWAITING_APPROVAL_STALE_MARGIN_MS = DAY_MS

/** §9a.5 (I10): the instant before which an `awaiting_approval_since` no longer protects a basket. */
export function resolveAwaitingApprovalStaleCutoff(now: Date, approvalExpiryDays?: number): Date {
  const days = typeof approvalExpiryDays === 'number' && Number.isFinite(approvalExpiryDays) && approvalExpiryDays > 0
    ? approvalExpiryDays
    : DEFAULT_APPROVAL_EXPIRY_DAYS
  return new Date(now.getTime() - days * DAY_MS - AWAITING_APPROVAL_STALE_MARGIN_MS)
}

const CODE_RELEASE_FAILED = 'cart.code_reservation_release_failed'

function reportCodeReleaseFailure(label: string, error: unknown, context: Record<string, unknown>): void {
  logger.warn(`${label} failed to release code reservations`, {
    ...context,
    error: error instanceof Error ? error.message : error,
  })
  reportTelemetryError(error, { module: 'cart', code: CODE_RELEASE_FAILED })
}

async function loadCodeIdsByCartId(
  em: EntityManager,
  scope: { tenantId: string; organizationId?: string },
  cartIds: string[],
): Promise<Map<string, string[]>> {
  if (cartIds.length === 0) return new Map()
  const codeIdsByCartId = new Map<string, Set<string>>()
  const applications = (await findWithDecryption(
    em,
    CartPromotionApplication,
    {
      cartId: { $in: cartIds },
      tenantId: scope.tenantId,
      ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
    },
    { fields: ['id', 'cartId', 'codeId'] },
    scope,
  )) as CartPromotionApplication[]
  for (const application of applications) {
    if (!application.codeId) continue
    const codeIds = codeIdsByCartId.get(application.cartId) ?? new Set<string>()
    codeIds.add(application.codeId)
    codeIdsByCartId.set(application.cartId, codeIds)
  }
  return new Map(Array.from(codeIdsByCartId, ([cartId, codeIds]) => [cartId, Array.from(codeIds)]))
}

async function releaseCodeIds(
  em: EntityManager,
  codeService: CartCodeServiceLike,
  cart: Cart,
  codeIds: string[],
  label: string,
): Promise<void> {
  for (const codeId of codeIds) {
    try {
      await codeService.releaseCode(em, codeId, cart.id, { tenantId: cart.tenantId, organizationId: cart.organizationId })
    } catch (error) {
      reportCodeReleaseFailure(label, error, { cartId: cart.id, codeId })
    }
  }
}

/**
 * Releases every distinct code reservation a cart still holds (its `CartPromotionApplication.codeId`s), by
 * `cartId` and with the cart's own tenant and organization (spec §6, §12). Runs after the cart's transition
 * committed and never throws: a failure is logged and reported, and promotions' own reservation TTL sweep
 * (`promotions/services/code-reservation-sweeper.ts`) is the safety net for a release that never ran.
 */
export async function releaseCartCodeReservations(
  em: EntityManager,
  codeService: CartCodeServiceLike,
  cart: Cart,
  label: string,
): Promise<void> {
  let codeIds: string[]
  try {
    const codeIdsByCartId = await loadCodeIdsByCartId(em, { tenantId: cart.tenantId, organizationId: cart.organizationId }, [cart.id])
    codeIds = codeIdsByCartId.get(cart.id) ?? []
  } catch (error) {
    reportCodeReleaseFailure(label, error, { cartId: cart.id })
    return
  }
  await releaseCodeIds(em, codeService, cart, codeIds, label)
}

async function loadPageCodeIds(
  em: EntityManager,
  codeService: CartCodeServiceLike | null,
  scope: CartSweepScope,
  cartIds: string[],
  label: string,
): Promise<Map<string, string[]>> {
  if (!codeService || cartIds.length === 0) return new Map()
  try {
    return await loadCodeIdsByCartId(em, { tenantId: scope.tenantId }, cartIds)
  } catch (error) {
    reportCodeReleaseFailure(label, error, { cartIds })
    return new Map()
  }
}

/**
 * Live line count per cart, in one query. Best effort, because the page already transitioned: a failed read
 * is logged and reported and answers `null`, so the page's events still fire with `lineCount: null`.
 */
async function countLinesByCartId(
  em: EntityManager,
  scope: CartSweepScope,
  cartIds: string[],
): Promise<Map<string, number> | null> {
  const lineCountByCartId = new Map<string, number>()
  if (cartIds.length === 0) return lineCountByCartId
  try {
    const lines = (await findWithDecryption(
      em,
      CartLine,
      { cartId: { $in: cartIds }, tenantId: scope.tenantId, deletedAt: null },
      { fields: ['id', 'cartId'] },
      { tenantId: scope.tenantId },
    )) as CartLine[]
    for (const line of lines) lineCountByCartId.set(line.cartId, (lineCountByCartId.get(line.cartId) ?? 0) + 1)
    return lineCountByCartId
  } catch (error) {
    logger.warn('cart:mark-abandoned failed to count the lines of a swept page', {
      cartIds,
      error: error instanceof Error ? error.message : error,
    })
    reportTelemetryError(error, { module: 'cart', code: 'cart.abandoned_line_count_failed' })
    return null
  }
}

function buildAbandonedPayload(cart: Cart, lineCount: number | null): Record<string, unknown> {
  return {
    cartId: cart.id,
    tenantId: cart.tenantId,
    organizationId: cart.organizationId,
    storeId: cart.storeId ?? null,
    channel: cart.channel,
    customerId: cart.customerId ?? null,
    customerUserId: cart.customerUserId ?? null,
    hasEmail: Boolean(cart.email),
    currencyCode: cart.currencyCode,
    grandTotalGrossAmount: cart.grandTotalGrossAmount ?? null,
    lineCount,
    lastActivityAt: cart.lastActivityAt.toISOString(),
  }
}

type CartLifecycleEventId =
  | 'cart.cart.abandoned'
  | 'cart.cart.expired'
  | 'cart.cart.purged'
  | 'cart.lock.timed_out'
  | 'cart.proposal.expired'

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
      cartId: payload.cartId ?? payload.proposalCartId,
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
 *
 * Per transitioned basket, after the transition: its code reservations are released by `cartId` when
 * `options.codeService` is set (§12, K11), then `cart.cart.abandoned` carries the K9 payload (§11): ids
 * and counts only, `hasEmail` instead of the address. The line count and the code ids cost one query
 * each per page.
 *
 * §9a.5 (K5, I10): a basket awaiting approval is skipped while its `awaiting_approval_since` is newer than
 * the approval expiry plus 24 h. The update repeats that predicate, so a flag set after the read is never
 * abandoned, and clears a stale flag in the same write.
 */
export async function sweepAbandonedCarts(
  em: EntityManager,
  scope: CartSweepScope,
  now: Date = new Date(),
  options: CartSweepOptions = {},
): Promise<CartSweepResult> {
  const codeService = options.codeService ?? null
  const cutoff = new Date(now.getTime() - resolveCartInactivityWindowMs())
  const notAwaitingApproval: FilterQuery<Cart> = {
    $or: [
      { awaitingApprovalSince: null },
      { awaitingApprovalSince: { $lt: resolveAwaitingApprovalStaleCutoff(now, options.approvalExpiryDays) } },
    ],
  }
  let transitioned = 0

  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const candidates = await findWithDecryption(
      em,
      Cart,
      {
        tenantId: scope.tenantId,
        kind: 'basket' as const,
        status: 'active' as const,
        lastActivityAt: { $lt: cutoff },
        ...notAwaitingApproval,
      },
      { limit: SWEEP_PAGE_SIZE, orderBy: { id: 'ASC' } },
      { tenantId: scope.tenantId },
    )
    if (!candidates.length) break

    const ids = candidates.map((cart) => cart.id)
    const affected = await em.nativeUpdate(
      Cart,
      { id: { $in: ids }, tenantId: scope.tenantId, kind: 'basket', status: 'active', ...notAwaitingApproval },
      { status: 'abandoned', resolvedAt: now, updatedAt: now, awaitingApprovalSince: null },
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
    const transitionedIds = transitionedCarts.map((cart) => cart.id)
    const lineCountByCartId = await countLinesByCartId(em, scope, transitionedIds)
    const codeIdsByCartId = await loadPageCodeIds(em, codeService, scope, transitionedIds, 'cart:mark-abandoned')
    for (const cart of transitionedCarts) {
      if (codeService) await releaseCodeIds(em, codeService, cart, codeIdsByCartId.get(cart.id) ?? [], 'cart:mark-abandoned')
      await emitCartLifecycleEvent(
        'cart.cart.abandoned',
        buildAbandonedPayload(cart, lineCountByCartId ? lineCountByCartId.get(cart.id) ?? 0 : null),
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
 * With `options.codeService`, each expired basket's code reservations are released by `cartId` after the
 * transition and before its event (§12, K11). The `cart.cart.expired` payload stays `{ cartId }`.
 * With `options.approvalService`, each expired basket's pending approval is withdrawn (`cart_expired`) and its
 * flag cleared, best effort (§9a.4).
 */
export async function sweepExpiredCarts(
  em: EntityManager,
  scope: CartSweepScope,
  now: Date = new Date(),
  options: CartSweepOptions = {},
): Promise<CartSweepResult> {
  const codeService = options.codeService ?? null
  const approvalService = options.approvalService ?? null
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
    const codeIdsByCartId = await loadPageCodeIds(
      em,
      codeService,
      scope,
      transitionedCarts.map((cart) => cart.id),
      'cart:expire',
    )
    for (const cart of transitionedCarts) {
      if (codeService) await releaseCodeIds(em, codeService, cart, codeIdsByCartId.get(cart.id) ?? [], 'cart:expire')
      if (approvalService) await settleCartApproval(approvalService, em, cart, 'cart_expired')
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

type ProposalAuthorSummary = { actorType: string | null; actorId: string | null; lineCount: number }

/**
 * The author and live customer-line count of every proposal on a page, in one query (§11): the author is the
 * lowest-numbered live customer line's. Best effort, because the page already transitioned: a failed read is
 * logged and reported and answers `null`, so the page's events still fire with null author fields.
 */
async function summarizeProposalAuthors(
  em: EntityManager,
  scope: CartSweepScope,
  cartIds: string[],
): Promise<Map<string, ProposalAuthorSummary> | null> {
  const summaries = new Map<string, ProposalAuthorSummary & { lineNumber: number }>()
  if (cartIds.length === 0) return summaries
  try {
    const lines = (await findWithDecryption(
      em,
      CartLine,
      { cartId: { $in: cartIds }, tenantId: scope.tenantId, origin: 'customer' as const, deletedAt: null },
      { fields: ['id', 'cartId', 'lineNumber', 'addedByActorType', 'addedByActorId'] },
      { tenantId: scope.tenantId },
    )) as CartLine[]
    for (const line of lines) {
      const current = summaries.get(line.cartId)
      if (!current) {
        summaries.set(line.cartId, {
          actorType: line.addedByActorType ?? null,
          actorId: line.addedByActorId ?? null,
          lineCount: 1,
          lineNumber: line.lineNumber,
        })
        continue
      }
      current.lineCount += 1
      if (line.lineNumber < current.lineNumber) {
        current.lineNumber = line.lineNumber
        current.actorType = line.addedByActorType ?? null
        current.actorId = line.addedByActorId ?? null
      }
    }
    return summaries
  } catch (error) {
    logger.warn('cart:expire-proposals failed to read the customer lines of a swept page', {
      cartIds,
      error: error instanceof Error ? error.message : error,
    })
    reportTelemetryError(error, { module: 'cart', code: 'cart.proposal_author_read_failed' })
    return null
  }
}

function buildProposalExpiredPayload(cart: Cart, summaries: Map<string, ProposalAuthorSummary> | null): Record<string, unknown> {
  const summary = summaries ? summaries.get(cart.id) ?? { actorType: null, actorId: null, lineCount: 0 } : null
  return {
    proposalCartId: cart.id,
    targetCartId: cart.proposedToCartId ?? null,
    tenantId: cart.tenantId,
    organizationId: cart.organizationId,
    authoredByActorType: summary?.actorType ?? null,
    authoredByActorId: summary?.actorId ?? null,
    lineCount: summary ? summary.lineCount : null,
  }
}

/**
 * §12 `expire-carts`, proposal branch (hourly): `kind = 'proposal' AND status = 'active' AND expiresAt < now()`
 * → `status = 'expired'`, `resolvedAt = now()`. The row stays readable until the purge (§7a.6).
 *
 * Per transitioned proposal, after the transition: its code reservations are released by `cartId` when
 * `options.codeService` is set, then `cart.proposal.expired` carries the §11 payload (author and line count from
 * the live customer lines, read once per page).
 */
export async function sweepExpiredProposals(
  em: EntityManager,
  scope: CartSweepScope,
  now: Date = new Date(),
  options: CartSweepOptions = {},
): Promise<CartSweepResult> {
  const codeService = options.codeService ?? null
  let transitioned = 0

  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const candidates = await findWithDecryption(
      em,
      Cart,
      { tenantId: scope.tenantId, kind: 'proposal' as const, status: 'active' as const, expiresAt: { $lt: now } },
      { limit: SWEEP_PAGE_SIZE, orderBy: { id: 'ASC' } },
      { tenantId: scope.tenantId },
    )
    if (!candidates.length) break

    const ids = candidates.map((cart) => cart.id)
    const affected = await em.nativeUpdate(
      Cart,
      { id: { $in: ids }, tenantId: scope.tenantId, kind: 'proposal', status: 'active' },
      { status: 'expired', resolvedAt: now, updatedAt: now },
    )
    if (affected === 0) break

    const transitionedCarts = await findWithDecryption(
      em,
      Cart,
      { id: { $in: ids }, tenantId: scope.tenantId, kind: 'proposal', status: 'expired', resolvedAt: now },
      {},
      { tenantId: scope.tenantId },
    )
    const transitionedIds = transitionedCarts.map((cart) => cart.id)
    const authorSummaries = await summarizeProposalAuthors(em, scope, transitionedIds)
    const codeIdsByCartId = await loadPageCodeIds(em, codeService, scope, transitionedIds, 'cart:expire-proposals')
    for (const cart of transitionedCarts) {
      if (codeService) await releaseCodeIds(em, codeService, cart, codeIdsByCartId.get(cart.id) ?? [], 'cart:expire-proposals')
      await emitCartLifecycleEvent(
        'cart.proposal.expired',
        buildProposalExpiredPayload(cart, authorSummaries),
        { tenantId: cart.tenantId, organizationId: cart.organizationId },
        'cart:expire-proposals',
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
 * §12 `purge-expired-carts` (daily): any kind, `resolvedAt IS NOT NULL AND resolvedAt < now() - 90 days`,
 * excluding any cart `CartMergeLog` still names as its `sourceCartId`/`targetCartId`/`proposalCartId`, and
 * any cart another cart's `proposedToCartId` still references → hard-delete the `Cart` row.
 * `CartLine`/`CartPromotionApplication`/`CartIdempotencyKey` cascade automatically
 * (`deleteRule: 'cascade'` on `cart_id`); `CartMergeLog`'s own cart FKs are
 * `deleteRule: 'restrict'`, which is exactly why a still-referenced cart is filtered out up
 * front rather than left to a failing `DELETE`. `carts.proposed_to_cart_id` is `restrict` too: a basket
 * that a proposal still points at is skipped and purges on a later tick, once that proposal is gone.
 *
 * A two-step fetch-then-filter against `CartMergeLog` rather than a single `NOT EXISTS` query —
 * `CartMergeLog` won't even have rows until Phase 7/merge ships, so this is not worth fighting
 * the ORM's query builder for.
 */
export async function purgeExpiredCarts(
  em: EntityManager,
  scope: CartSweepScope,
  now: Date = new Date(),
  options: Pick<CartSweepOptions, 'approvalService'> = {},
): Promise<CartSweepResult> {
  const approvalService = options.approvalService ?? null
  const cutoff = new Date(now.getTime() - PURGE_RETENTION_DAYS * DAY_MS)
  const base: FilterQuery<Cart> = {
    tenantId: scope.tenantId,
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
    const proposalRefs = (await findWithDecryption(
      em,
      Cart,
      { tenantId: scope.tenantId, proposedToCartId: { $in: candidateIds } },
      { fields: ['id', 'proposedToCartId'] },
      { tenantId: scope.tenantId },
    )) as Cart[]
    for (const ref of proposalRefs) {
      if (ref.proposedToCartId) excludedIds.add(ref.proposedToCartId)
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
        if (approvalService && cart.kind === 'basket') await withdrawPendingCartApproval(approvalService, cart, 'cart_purged')
        const affected = await em.nativeDelete(Cart, { id: cart.id, tenantId: scope.tenantId })
        if (affected === 0) continue
        await emitCartLifecycleEvent(
          'cart.cart.purged',
          {
            cartId: cart.id,
            tenantId: cart.tenantId,
            organizationId: cart.organizationId,
            kind: cart.kind,
            proposedToCartId: cart.proposedToCartId ?? null,
          },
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
