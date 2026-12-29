import { asValue } from 'awilix'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { serializeMoney } from '@open-mercato/shared/lib/money/serialization'
import type { PromotionsService } from '@open-mercato/promotions/modules/promotions/lib/types'
import { E } from '#generated/entities.ids.generated'
import { Cart, CartLine, CartPromotionApplication } from '../data/entities'
import type { CartConvertedDocumentKind, CartLockPurpose } from '../data/entities'
import { cartConversionDocumentIdSchema, cartMarkConvertedLineMapSchema } from '../data/validators'
import type { CartMarkConvertedLineMapEntry } from '../data/validators'
import { recordBasketMutationActivity } from '../lib/cartActivity'
import { warnMissingSessionBinding } from '../lib/sessionBinding'
import type { ResolvedCartRouteContext } from '../lib/routeContext'
import { assertCartCurrencyUnchanged, resolveCartCurrencyDecimalPlaces } from '../lib/exactPricing'
import {
  approvalForCart,
  approvalQualifies,
  computeGoodsGrossExact,
  tryResolveTransactionBoundApprovalService,
} from '../lib/approvalGate'
import { resolveQuoteConversionApprovalDecision, withdrawAndClearCartApproval } from '../lib/approvalLifecycle'
import { withCartLineMutationLock } from '../lib/lineMutationLock'
import { resolveCartLockTimeoutMs } from '../lib/sweepConfig'
import { assertCartNotLocked } from '../lib/lockGuard'
import { applyStoredBuyerIdentity, hasStoredBuyer, refreshStoredBuyerIdentity } from '../lib/storedBuyerRefresh'
import type { StoredBuyerRefreshResult } from '../lib/storedBuyerRefresh'
import { emitCartEvent } from '../events'
import { loadCartRepriceLines, prepareCartReprice, toCartSummary } from './cart'
import type { CartRepriceInput, CartRepricePlan, CartRepriceResult, CartSummary } from './cart'

// Step 7.5 — §9's `active -> locked`, `locked -> active` and `locked -> converted` rows:
// `cart.lock`, `cart.unlock`, `cart.markConverted`. §10 is explicit that none of the three
// has a public route in this release ("`checkout` calls the DI service/command directly,
// in-process") — there is no `checkout` module in this worktree yet, so none of these three
// commands has a real caller today. That is the expected state this step leaves them in,
// not a gap: the DI facade (`cart/di.ts`'s `cartService`) and these commands are the seam
// a future `checkout` module reaches for.
//
// None of the three is in §3.1a's undo table ("a lock is a checkout-session concern, not
// buyer content"; "terminal; the cart becomes read-only history once a `SalesOrder`
// exists") — no `undo` handler, matching this file set's own precedent for a non-undoable
// command (`cart.reprice`, `cart.lines.update`, `cart.promotions.apply`/`.remove`), none of
// which carry a `buildLog` audit entry either. Same choice made here: the significant-event
// trail for these three lives in the `cart.lock.*`/`cart.cart.converted` events below, not
// in `action_logs`.

const CART_ENTITY_ID = E.cart.cart
const cartCrudIndexer: CrudIndexerConfig<Cart> = { entityType: CART_ENTITY_ID }
const cartCrudEvents: CrudEventsConfig<Cart> = {
  module: 'cart',
  entity: 'cart',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

function getCartIdentifiers(cart: Cart) {
  return { id: cart.id, organizationId: cart.organizationId, tenantId: cart.tenantId }
}

type CartLockScope = { tenantId: string; organizationId: string }

export const MIN_LOCK_TTL_MS = 60_000
export const MAX_LOCK_TTL_MS = 86_400_000

/** §9.1 (rev 10 — C1): a caller that sends no `lockTtlMs` keeps `CART_LOCK_TIMEOUT_MINUTES`. */
export function resolveLockTtlMs(lockTtlMs: number | undefined): number {
  if (lockTtlMs === undefined) return resolveCartLockTimeoutMs()
  if (!Number.isFinite(lockTtlMs) || lockTtlMs < MIN_LOCK_TTL_MS || lockTtlMs > MAX_LOCK_TTL_MS) {
    throw new CrudHttpError(400, { error: '[internal] invalid_lock_ttl_ms', code: 'invalid_lock_ttl_ms' })
  }
  return lockTtlMs
}

/**
 * §9.1 attempt fence (rev 10.2 — D-R5-CA14): the lock holder is the pair
 * `(checkout_session_id, checkout_attempt)`. An omitted attempt is `null` and matches only an
 * unversioned lock; a present attempt matches only a lock carrying that attempt.
 */
export type CartLockHolder = { checkoutSessionId: string; checkoutAttempt: number | null }

function toLockHolder(input: { checkoutSessionId: string; checkoutAttempt?: number }): CartLockHolder {
  return { checkoutSessionId: input.checkoutSessionId, checkoutAttempt: input.checkoutAttempt ?? null }
}

export function isLockHeldBy(
  cart: Pick<Cart, 'status' | 'checkoutSessionId' | 'checkoutAttempt'>,
  holder: CartLockHolder,
): boolean {
  return (
    cart.status === 'locked'
    && cart.checkoutSessionId === holder.checkoutSessionId
    && (cart.checkoutAttempt ?? null) === holder.checkoutAttempt
  )
}

function lockHolderWhere(holder: CartLockHolder) {
  return { status: 'locked' as const, checkoutSessionId: holder.checkoutSessionId, checkoutAttempt: holder.checkoutAttempt }
}

const MAX_CHECKOUT_ATTEMPT = 2_147_483_647

/** §9.1: `checkoutAttempt` is checkout's `submit_attempt`, a positive integer that fits the `int` column when present. */
export function assertCheckoutAttemptInput(checkoutAttempt: unknown): void {
  if (checkoutAttempt === undefined) return
  if (
    typeof checkoutAttempt === 'number'
    && Number.isInteger(checkoutAttempt)
    && checkoutAttempt > 0
    && checkoutAttempt <= MAX_CHECKOUT_ATTEMPT
  ) return
  throw new CrudHttpError(400, { error: '[internal] checkoutAttempt must be a positive integer of at most 2147483647' })
}

function isLockLive(cart: Pick<Cart, 'lockExpiresAt'>, now: Date): boolean {
  return cart.lockExpiresAt != null && cart.lockExpiresAt.getTime() > now.getTime()
}

function cartLockLost(): CrudHttpError {
  return new CrudHttpError(409, { error: '[internal] cart_lock_lost', code: 'cart_lock_lost' })
}

async function loadBasketCart(em: EntityManager, scope: CartLockScope, cartId: string): Promise<Cart | null> {
  return findOneWithDecryption(
    em,
    Cart,
    { id: cartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
    {},
    scope,
  )
}

// ---------------------------------------------------------------------------
// cart.lock
// ---------------------------------------------------------------------------

export type CartLockInput = {
  cartId: string
  tenantId: string
  organizationId: string
  /** Opaque id supplied by the lock caller (§4.1/§9) — persisted as `Cart.checkoutSessionId`
   * and returned in every subsequent `423 cart_locked` body until the lock clears. */
  checkoutSessionId: string
  /**
   * §9.1 attempt fence (rev 10.2 — D-R5-CA14): checkout's `submit_attempt`, persisted as
   * `checkout_attempt` by a fresh lock. Omitted, the lock is unversioned.
   */
  checkoutAttempt?: number
  /**
   * §9.1 "Route context" (C2, I7): required for a fresh lock of a `storefront` cart, which
   * answers `400 assortment_scope_required_for_storefront_channel` without it; its tenant,
   * organization, store and (on an identified cart) customer user must be the cart's, else the
   * uniform `404`. Dropped for every other channel, so no request-host scope reaches the
   * re-price of a `pay_link`/`api`/`pos`/`agent` cart. An extend never needs it.
   */
  routeContext?: ResolvedCartRouteContext
  /** §9.1 (rev 10 — C1): lock lifetime, `MIN_LOCK_TTL_MS..MAX_LOCK_TTL_MS`; default `resolveCartLockTimeoutMs()`. */
  lockTtlMs?: number
  /**
   * §9.1 (rev 10.1 — D-R5-CA3): persisted as `lock_purpose` by a fresh lock; an extend keeps
   * the stored purpose. Default `'order'`. (rev 10.19 — RL-62) On this holder's live lock with a
   * different stored purpose, the call switches the purpose after the fresh-lock checks.
   */
  purpose?: CartLockPurpose
  /**
   * §9.1 (rev 10.1 — D-R5-CA11): extend this session's live lock and nothing else. Any other
   * state answers `409 cart_lock_lost` and changes nothing; never a fresh lock.
   */
  extendOnly?: boolean
}

export type CartLockResult = {
  cart: CartSummary
  priceChanges: CartRepriceResult['priceChanges']
  warnings?: CartRepriceResult['warnings']
  /**
   * `true` when this call extended the session's live lock; `false` for a fresh lock. The
   * built-in `cart.lock` always sets it. Optional so a `cartService` replacement written for the
   * Release 4 result (`{ cart, priceChanges }`) still type-checks (STABLE DI contract); callers
   * read `extended === true`.
   */
  extended?: boolean
}

const TERMINAL_LOCK_STATUSES = new Set(['merged', 'expired', 'converted'])

type LockAcquisitionSource =
  | { status: 'active' }
  | (ReturnType<typeof lockHolderWhere> & { lockExpiresAt: { $lte: Date } })
  | (ReturnType<typeof lockHolderWhere> & { lockExpiresAt: { $gt: Date }; lockPurpose: CartLockPurpose })

function requestedLockPurpose(purpose: CartLockPurpose | undefined): CartLockPurpose {
  return purpose === 'quote' ? 'quote' : 'order'
}

/**
 * §9.1 (rev 10.19 — RL-62): the stored purpose this call switches away from, when the cart is this
 * holder's live lock with a non-null `lock_purpose` other than the requested one; otherwise `null`.
 */
function resolvePurposeSwitch(
  cart: Cart,
  holder: CartLockHolder,
  purpose: CartLockPurpose,
  now: Date,
): CartLockPurpose | null {
  if (!isLockHeldBy(cart, holder) || !isLockLive(cart, now)) return null
  const stored = cart.lockPurpose ?? null
  return stored && stored !== purpose ? stored : null
}

/** Under the cart lock: still this holder's live lock with the old purpose, else the losing answers. */
function assertPurposeSwitchable(
  cart: Cart,
  holder: CartLockHolder,
  purpose: CartLockPurpose,
  switchFrom: CartLockPurpose,
  now: Date,
): void {
  if (resolvePurposeSwitch(cart, holder, purpose, now) === switchFrom) return
  if (TERMINAL_LOCK_STATUSES.has(cart.status)) throw cartNotActive(cart.status)
  if (cart.status === 'locked' && !isLockHeldBy(cart, holder)) assertCartNotLocked(cart)
  throw cartLockConflict()
}

function cartNotActive(status: string): CrudHttpError {
  return new CrudHttpError(409, { error: '[internal] cart_not_active', code: 'cart_not_active', status })
}

function storefrontScopeRequired(): CrudHttpError {
  return new CrudHttpError(400, {
    error: '[internal] assortment_scope_required_for_storefront_channel',
    code: 'assortment_scope_required_for_storefront_channel',
  })
}

/** §9.1 "Route context" (C2, I7): the context a fresh lock re-prices with, or none. */
function resolveFreshLockRouteContext(
  cart: Cart,
  scope: CartLockScope,
  routeContext: ResolvedCartRouteContext | undefined,
): ResolvedCartRouteContext | undefined {
  if (cart.channel !== 'storefront') return undefined
  if (!routeContext) throw storefrontScopeRequired()
  const sameScope = routeContext.tenantId === scope.tenantId && routeContext.organizationId === scope.organizationId
  const sameStore = routeContext.storeId === cart.storeId
  const sameBuyer = !cart.customerUserId || routeContext.customerUserId === cart.customerUserId
  if (!sameScope || !sameStore || !sameBuyer) throw notFound('[internal] cart not found')
  return routeContext
}

/**
 * §9.1 "Order of checks": a fresh lock reaches the route-context check only for a storefront
 * cart it can still take. An `extendOnly` call, this holder's live lock and every refusal the
 * command answers first need no context, so the `cartService` facade resolves none for them.
 * A purpose switch on this holder's live lock re-prices, so it needs one (RL-62).
 */
export function freshLockNeedsRouteContext(
  cart: Cart,
  input: { checkoutSessionId: string; checkoutAttempt?: number; extendOnly?: boolean; purpose?: CartLockPurpose },
  now: Date,
): boolean {
  if (input.extendOnly || cart.channel !== 'storefront') return false
  const holder = toLockHolder(input)
  if (isLockHeldBy(cart, holder) && isLockLive(cart, now)) {
    return resolvePurposeSwitch(cart, holder, requestedLockPurpose(input.purpose), now) !== null
  }
  try {
    assertFreshLockable(cart, holder, now)
  } catch (error) {
    if (error instanceof CrudHttpError) return false
    throw error
  }
  return true
}

function cartLockConflict(): CrudHttpError {
  return new CrudHttpError(409, { error: '[internal] cart_lock_conflict', code: 'cart_lock_conflict' })
}

/**
 * §9.1 "Order of checks on a fresh lock" (D-R5-CA2, D-R5-CA11): `active` and `abandoned`
 * proceed, as does this holder's lapsed lock; `merged`/`expired`/`converted` answer
 * `409 cart_not_active`, another holder's lock `423 cart_locked`, and this holder's live lock
 * `409 cart_lock_conflict` (a concurrent twin of this call won).
 */
function assertFreshLockable(cart: Cart, holder: CartLockHolder, now: Date): void {
  if (TERMINAL_LOCK_STATUSES.has(cart.status)) throw cartNotActive(cart.status)
  if (cart.status !== 'locked') return
  if (!isLockHeldBy(cart, holder)) assertCartNotLocked(cart)
  if (isLockLive(cart, now)) throw cartLockConflict()
}

/** §9.1 losing acquisition (rev 10.4 — D-R5-CA17): answered by the row the re-read finds. */
async function refuseLostLockAcquisition(em: EntityManager, cart: Cart, holder: CartLockHolder): Promise<never> {
  if (!(await em.refresh(cart))) throw notFound('[internal] cart not found')
  if (TERMINAL_LOCK_STATUSES.has(cart.status)) throw cartNotActive(cart.status)
  if (cart.status === 'locked' && !isLockHeldBy(cart, holder)) assertCartNotLocked(cart)
  throw cartLockConflict()
}

/**
 * §9 `locked → locked`, §9.1 "Lock TTL and extend": under the cart lock, re-read the row and
 * move `lock_expires_at` only while it is this session's live lock, by a write conditional on
 * the holder and `lock_expires_at > now`. Nothing else runs. Returns whether this call won.
 */
async function extendLiveLock(
  em: EntityManager,
  cart: Cart,
  scope: CartLockScope,
  holder: CartLockHolder,
  lockTtlMs: number,
): Promise<boolean> {
  let extended = false
  await withCartLineMutationLock(
    em,
    cart.id,
    [
      async () => {
        const now = new Date()
        if (!(await em.refresh(cart))) return
        if (!isLockHeldBy(cart, holder) || !isLockLive(cart, now)) return
        const affected = await em.nativeUpdate(
          Cart,
          {
            id: cart.id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            ...lockHolderWhere(holder),
            lockExpiresAt: { $gt: now },
          },
          { lockExpiresAt: new Date(now.getTime() + lockTtlMs), updatedAt: now },
        )
        if (affected === 0) return
        await em.refresh(cart)
        extended = true
      },
    ],
    'cart.lock.extend',
  )
  if (!extended) return false
  await emitCartEvent('cart.lock.extended', {
    cartId: cart.id,
    tenantId: cart.tenantId,
    organizationId: cart.organizationId,
    checkoutSessionId: cart.checkoutSessionId,
  }, organizationEventScope(cart))
  return true
}

/**
 * §9a.3 on a fresh `purpose: 'order'` lock, judged on the totals and `requiresApproval` just
 * recomputed under the cart lock and on the buyer after the stored-buyer refresh. The approval
 * is read on the lock's `em` (#8414); without the factory no approval qualifies. Returns the
 * refusal, or `null` when the cart may lock.
 */
async function findApprovalGateRefusal(
  container: SoftResolver,
  em: EntityManager,
  cart: Cart,
  scope: CartLockScope,
): Promise<CrudHttpError | null> {
  if (!cart.requiresApproval) return null
  if (!cart.customerUserId) {
    return new CrudHttpError(409, {
      error: '[internal] approval_requires_identified_buyer',
      code: 'approval_requires_identified_buyer',
    })
  }
  const goodsGrossExact = computeGoodsGrossExact(cart.totals)
  const approvalService = tryResolveTransactionBoundApprovalService(container, em)
  const approval = cart.approvalId && approvalService
    ? approvalForCart(await approvalService.getApproval({ scope, approvalId: cart.approvalId }), cart.id)
    : null
  if (approvalQualifies({ approval, cartCurrencyCode: cart.currencyCode, goodsGrossExact })) return null
  return new CrudHttpError(409, {
    error: '[internal] cart_requires_approval',
    code: 'cart_requires_approval',
    approval: approval
      ? {
          id: approval.id,
          status: approval.status,
          amountGross: serializeMoney(approval.amountGross).amount,
          currencyCode: approval.amountGross.currency.code,
        }
      : null,
    amountGross: goodsGrossExact,
    currencyCode: cart.currencyCode,
  })
}

function extendedLockResult(cart: Cart): CartLockResult {
  return { cart: toCartSummary(cart), priceChanges: [], extended: true }
}

const lockCartCommand: CommandHandler<CartLockInput, CartLockResult> = {
  id: 'cart.lock',
  isUndoable: false,
  async execute(input, ctx) {
    const scope: CartLockScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const lockTtlMs = resolveLockTtlMs(input.lockTtlMs)
    assertCheckoutAttemptInput(input.checkoutAttempt)
    const holder = toLockHolder(input)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const cart = await loadBasketCart(em, scope, input.cartId)
    if (!cart) throw notFound('[internal] cart not found')
    if (input.extendOnly) {
      if (await extendLiveLock(em, cart, scope, holder, lockTtlMs)) return extendedLockResult(cart)
      throw cartLockLost()
    }
    const purpose = requestedLockPurpose(input.purpose)
    const switchFrom = resolvePurposeSwitch(cart, holder, purpose, new Date())
    if (!switchFrom && isLockHeldBy(cart, holder) && isLockLive(cart, new Date())) {
      if (await extendLiveLock(em, cart, scope, holder, lockTtlMs)) return extendedLockResult(cart)
    }
    if (!switchFrom) assertFreshLockable(cart, holder, new Date())
    const routeContext = resolveFreshLockRouteContext(cart, scope, input.routeContext)
    // §6a.4 lock row (D-R5-CA19, TRUST-06): resolved before the cart lock, so no network call
    // runs under it; a refusal writes nothing and leaves the cart as it is.
    const buyerRefresh: StoredBuyerRefreshResult | null =
      cart.channel !== 'storefront' && hasStoredBuyer(cart)
        ? await refreshStoredBuyerIdentity(ctx.container, cart, 'lock')
        : null
    const refreshedBuyer = { customerId: cart.customerId ?? null, customerUserId: cart.customerUserId ?? null }
    // Resolved before the locked transaction, so it never needs a second pooled connection.
    const expectedCurrencyCode = cart.currencyCode
    const currencyDecimalPlaces = await resolveCartCurrencyDecimalPlaces(ctx.container, cart)

    // §9/§6a.2/§6a.5/D-R4-22: forces a whole-cart re-price AND (via `prepareCartReprice`'s
    // `runWholeCartRevisibilityPass`) the whole-cart re-visibility pass, with a
    // freshly-resolved buyer context, BEFORE this command ever checks for a still-flagged line.
    const repriceInput: CartRepriceInput = {
      cartId: input.cartId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      trigger: 'lock',
      routeContext,
    }
    // Taken again once the lock is held, so a wait for the lock never shortens the lock's TTL.
    let now = new Date()
    let lockedFrom: LockAcquisitionSource = { status: 'active' }
    const locked: { plan?: CartRepricePlan; hasUnavailableLines: boolean; approvalRefusal: CrudHttpError | null } = {
      hasUnavailableLines: false,
      approvalRefusal: null,
    }

    // §8.1 (rev 10.1 — I1): the re-price, the flagged-line check and the transition all run
    // from one read taken under the `cart:lines:<cartId>` lock every line write, merge and
    // undo takes, so a contender that loses the lock never writes prices, promotions or
    // totals onto a cart another contender has already locked.
    await withCartLineMutationLock(
      em,
      cart.id,
      [
        async () => {
          now = new Date()
          if (!(await em.refresh(cart))) throw notFound('[internal] cart not found')
          if (switchFrom) assertPurposeSwitchable(cart, holder, purpose, switchFrom, now)
          else assertFreshLockable(cart, holder, now)
          resolveFreshLockRouteContext(cart, scope, routeContext)
          assertCartCurrencyUnchanged(cart, expectedCurrencyCode)
          if (buyerRefresh?.status === 'refreshed') {
            const sameBuyer =
              (cart.customerId ?? null) === refreshedBuyer.customerId
              && (cart.customerUserId ?? null) === refreshedBuyer.customerUserId
            if (!sameBuyer) throw cartLockConflict()
            applyStoredBuyerIdentity(cart, buyerRefresh.fields)
          }
          if (cart.status === 'abandoned') await recordBasketMutationActivity(em, cart, now)
          lockedFrom = switchFrom
            ? { ...lockHolderWhere(holder), lockExpiresAt: { $gt: now }, lockPurpose: switchFrom }
            : cart.status === 'locked'
              ? { ...lockHolderWhere(holder), lockExpiresAt: { $lte: now } }
              : { status: 'active' }
          const lines = await loadCartRepriceLines(em, cart)
          const plan = prepareCartReprice({ em, container: ctx.container, cart, lines, input: repriceInput, now, currencyDecimalPlaces })
          locked.plan = plan
          await withAtomicFlush(em, plan.phases, { transaction: true, label: 'cart.lock' })
        },
        async () => {
          // A line the re-visibility pass just flagged keeps its flag: the re-price commits
          // and the lock is refused after it, as when the re-price ran on its own.
          if (locked.plan?.lines.some((line) => line.flagState != null)) {
            locked.hasUnavailableLines = true
            return
          }
          // §9a.3: refused like a flagged line, so the re-price and `requiresApproval` commit.
          if (purpose === 'order') {
            locked.approvalRefusal = await findApprovalGateRefusal(ctx.container, em, cart, scope)
            if (locked.approvalRefusal) return
          }
          // Compare-and-set on the status read under the lock (`active`, or this holder's lapsed
          // lock): a writer that changes status without this lock still cannot be overwritten.
          // A lost race rolls the whole attempt back, re-price included, and emits nothing.
          const lockExpiresAt = new Date(now.getTime() + lockTtlMs)
          const affected = await em.nativeUpdate(
            Cart,
            { id: cart.id, tenantId: scope.tenantId, organizationId: scope.organizationId, ...lockedFrom },
            {
              status: 'locked',
              lockedAt: now,
              lockExpiresAt,
              checkoutSessionId: holder.checkoutSessionId,
              checkoutAttempt: holder.checkoutAttempt,
              lockPurpose: purpose,
            },
          )
          if (affected === 0) await refuseLostLockAcquisition(em, cart, holder)
          await em.refresh(cart)
        },
      ],
      'cart.lock',
    )
    const plan = locked.plan
    if (!plan) throw new Error('[internal] cart.lock finished without a reprice plan')

    await plan.emitSideEffects()
    if (locked.hasUnavailableLines) {
      throw new CrudHttpError(409, { error: '[internal] cart_has_unavailable_lines', code: 'cart_has_unavailable_lines' })
    }
    if (locked.approvalRefusal) throw locked.approvalRefusal
    await emitCartEvent('cart.lock.acquired', {
      cartId: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      checkoutSessionId: cart.checkoutSessionId,
    }, organizationEventScope(cart))

    const repriceResult = plan.buildResult()
    return {
      cart: toCartSummary(cart),
      priceChanges: repriceResult.priceChanges,
      ...(repriceResult.warnings && repriceResult.warnings.length > 0 ? { warnings: repriceResult.warnings } : {}),
      extended: false,
    }
  },
}

// ---------------------------------------------------------------------------
// Session binding (§9.1, D-R5-CA1, D-R5-CA13)
// ---------------------------------------------------------------------------

type ReleasableHolderWhere = { status: 'locked'; checkoutSessionId: string | null; checkoutAttempt: number | null }

/**
 * The holder a release or conversion may act on: a present id must hold the lock with the given
 * attempt (§9.1 pair); an omitted id keeps the Release 4 behaviour only on an unversioned lock and
 * acts on whatever session holds it. An omitted id on an attempt-scoped lock is the uniform `404`.
 */
function resolveReleasableHolder(
  cart: Cart,
  input: { checkoutSessionId?: string; checkoutAttempt?: number },
): ReleasableHolderWhere {
  if (cart.status !== 'locked') throw notFound('[internal] cart not found')
  if (input.checkoutSessionId === undefined) {
    if (input.checkoutAttempt !== undefined || cart.checkoutAttempt != null) throw notFound('[internal] cart not found')
    return { status: 'locked', checkoutSessionId: cart.checkoutSessionId ?? null, checkoutAttempt: null }
  }
  const holder = toLockHolder({ checkoutSessionId: input.checkoutSessionId, checkoutAttempt: input.checkoutAttempt })
  if (!isLockHeldBy(cart, holder)) throw notFound('[internal] cart not found')
  return lockHolderWhere(holder)
}

type CartSessionBindingInput = {
  /**
   * The checkout session that holds the lock (§9.1). When present it is always enforced: a
   * mismatch, or a cart not locked by this session, is the uniform `404`.
   *
   * @deprecated Omitting `checkoutSessionId` keeps the Release 4 behaviour and logs
   * `cart.session_binding.missing`; the field becomes required and an omitted id the uniform
   * `404` in a later minor release. earliest-removal=0.13.0
   */
  checkoutSessionId?: string
  /**
   * §9.1 attempt fence (rev 10.2 — D-R5-CA14): the holder's checkout attempt. Omitted, it matches
   * only an unversioned lock.
   */
  checkoutAttempt?: number
}

// ---------------------------------------------------------------------------
// cart.unlock
// ---------------------------------------------------------------------------

export type CartUnlockInput = {
  cartId: string
  tenantId: string
  organizationId: string
} & CartSessionBindingInput

export type CartUnlockResult = { cart: CartSummary }

const unlockCartCommand: CommandHandler<CartUnlockInput, CartUnlockResult> = {
  id: 'cart.unlock',
  isUndoable: false,
  async execute(input, ctx) {
    const scope: CartLockScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    assertCheckoutAttemptInput(input.checkoutAttempt)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const cart = await loadBasketCart(em, scope, input.cartId)
    if (!cart) throw notFound('[internal] cart not found')
    if (input.checkoutSessionId === undefined) warnMissingSessionBinding('cart.unlock', cart.id, ctx)

    // §9.1 lapsed-lock table: a lapsed lock not yet swept unlocks, as the sweeper would.
    await withCartLineMutationLock(
      em,
      cart.id,
      [
        async () => {
          const now = new Date()
          if (!(await em.refresh(cart))) throw notFound('[internal] cart not found')
          const holder = resolveReleasableHolder(cart, input)
          const affected = await em.nativeUpdate(
            Cart,
            { id: cart.id, tenantId: scope.tenantId, organizationId: scope.organizationId, ...holder },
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
          if (affected === 0) throw notFound('[internal] cart not found')
          await em.refresh(cart)
        },
      ],
      'cart.unlock',
    )

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: cart,
      identifiers: getCartIdentifiers(cart),
      events: cartCrudEvents,
      indexer: cartCrudIndexer,
    })
    await emitCartEvent('cart.lock.released', {
      cartId: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
    }, organizationEventScope(cart))

    return { cart: toCartSummary(cart) }
  },
}

// ---------------------------------------------------------------------------
// cart.markConverted
// ---------------------------------------------------------------------------

export type CartMarkConvertedInput = {
  cartId: string
  tenantId: string
  organizationId: string
  /** The order this conversion created; checked against `lock_purpose` (§9.1, D-R5-CA3). */
  salesOrderId?: string
  /** The quote this conversion created; checked against `lock_purpose` (§9.1, D-R5-CA3). */
  salesQuoteId?: string
  /**
   * §9.1 "Conversion payload" (K8, D-R5-26): every live line of the cart once, gift lines
   * included, each with the one document line id that matches the outcome. Omitted, the check
   * is skipped (Release 4 callers).
   */
  lineMap?: CartMarkConvertedLineMapEntry[]
} & CartSessionBindingInput

/** `alreadyConverted` is `true` only on a replay of the same conversion (D-R5-CA12). */
export type CartMarkConvertedResult = { cart: CartSummary; alreadyConverted?: boolean }

function lineMapInvalid(): CrudHttpError {
  return new CrudHttpError(400, { error: '[internal] cart_convert_line_map_invalid', code: 'cart_convert_line_map_invalid' })
}

type ConversionDocument = { kind: CartConvertedDocumentKind; id: string }

function presentDocumentId(value: string | null | undefined): string | undefined {
  return value === null || value === undefined ? undefined : value
}

/**
 * A `null` document id counts as absent. With a `checkoutSessionId` the id is recorded in a
 * `uuid` column, so it must be a UUID there (`400` otherwise, nothing written).
 */
function conversionDocumentOf(input: CartMarkConvertedInput): ConversionDocument | null {
  const salesOrderId = presentDocumentId(input.salesOrderId)
  const salesQuoteId = presentDocumentId(input.salesQuoteId)
  if (salesOrderId !== undefined && salesQuoteId !== undefined) throw lineMapInvalid()
  const document: ConversionDocument | null =
    salesOrderId !== undefined
      ? { kind: 'order', id: salesOrderId }
      : salesQuoteId !== undefined
        ? { kind: 'quote', id: salesQuoteId }
        : null
  if (document && input.checkoutSessionId !== undefined && !cartConversionDocumentIdSchema.safeParse(document.id).success) {
    throw new CrudHttpError(400, { error: '[internal] the conversion document id must be a UUID' })
  }
  return document
}

/**
 * §9.1 (K8, D-R5-26): the map covers every live line exactly once, names no other line, and each
 * entry carries exactly the line id of the outcome. A map without a document id has no outcome
 * to check against, so it is refused.
 */
export function validateConversionLineMap(
  lineMap: CartMarkConvertedInput['lineMap'],
  document: ConversionDocument | null,
  liveLineIds: Set<string>,
): CartMarkConvertedLineMapEntry[] | undefined {
  if (lineMap === undefined) return undefined
  const parsed = cartMarkConvertedLineMapSchema.safeParse(lineMap)
  if (!parsed.success || !document) throw lineMapInvalid()
  const expectedKey = document.kind === 'order' ? 'salesOrderLineId' : 'salesQuoteLineId'
  const otherKey = document.kind === 'order' ? 'salesQuoteLineId' : 'salesOrderLineId'
  const seen = new Set<string>()
  for (const entry of parsed.data) {
    if (entry[expectedKey] === undefined || entry[otherKey] !== undefined) throw lineMapInvalid()
    if (seen.has(entry.cartLineId) || !liveLineIds.has(entry.cartLineId)) throw lineMapInvalid()
    seen.add(entry.cartLineId)
  }
  if (seen.size !== liveLineIds.size) throw lineMapInvalid()
  return parsed.data
}

const conversionLogger = createLogger('cart').child({ component: 'conversion' })

async function loadConversionCodeIds(em: EntityManager, scope: CartLockScope, cartId: string): Promise<string[]> {
  const applications = (await findWithDecryption(
    em,
    CartPromotionApplication,
    { cartId, tenantId: scope.tenantId, organizationId: scope.organizationId },
    {},
    scope,
  )) as CartPromotionApplication[]
  return Array.from(new Set(applications.map((application) => application.codeId).filter((codeId): codeId is string => !!codeId)))
}

/**
 * §9.1 "Codes on conversion" (V9): after the conversion commits, the cart's code reservations are
 * released by `cartId`, for both outcomes. Best effort: a failure is logged and reported and never
 * fails the conversion.
 */
async function releaseConvertedCartCodes(ctx: CommandRuntimeContext, cart: Cart, codeIds: string[]): Promise<void> {
  if (codeIds.length === 0) return
  let promotionsService: PromotionsService
  try {
    ctx.container.register({ auth: asValue({ tenantId: cart.tenantId, orgId: cart.organizationId }) })
    promotionsService = ctx.container.resolve<PromotionsService>('promotionsService')
  } catch (error) {
    conversionLogger.error('cart conversion could not resolve promotionsService to release its codes', { err: error, cartId: cart.id })
    getTelemetryRuntime()?.reportError(error, { module: 'cart', code: 'cart.conversion_code_release_failed' })
    return
  }
  for (const codeId of codeIds) {
    try {
      await promotionsService.releaseCode(codeId, cart.id)
    } catch (error) {
      conversionLogger.error('cart conversion could not release a code reservation', { err: error, cartId: cart.id, codeId })
      getTelemetryRuntime()?.reportError(error, { module: 'cart', code: 'cart.conversion_code_release_failed' })
    }
  }
}

/**
 * §9a.4 (RL-37): a quote-outcome conversion withdraws the cart's pending approval after commit,
 * unless `cartQuoteConversionApprovalPolicy` keeps it. The order outcome never calls this.
 */
async function settleQuoteConversionApproval(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  cart: Cart,
  salesQuoteId: string,
): Promise<void> {
  const approvalId = cart.approvalId
  if (!approvalId) return
  const decision = await resolveQuoteConversionApprovalDecision(ctx.container, {
    tenantId: cart.tenantId,
    organizationId: cart.organizationId,
    cartId: cart.id,
    approvalId,
    salesQuoteId,
  })
  if (decision === 'keep') return
  await withdrawAndClearCartApproval(ctx.container, em, cart, 'cart_converted_as_quote')
}

/**
 * §9.1 "Conversion replay" (D-R5-CA12): the same session, attempt (`converted_checkout_attempt`,
 * both null when unversioned) and document kind and id as the recorded conversion.
 */
function isConversionReplay(cart: Cart, input: CartMarkConvertedInput, document: ConversionDocument | null): boolean {
  if (cart.status !== 'converted' || input.checkoutSessionId === undefined || !document) return false
  if (!cart.convertedDocumentId || !cart.convertedDocumentKind) return false
  return (
    cart.checkoutSessionId === input.checkoutSessionId
    && (cart.convertedCheckoutAttempt ?? null) === (input.checkoutAttempt ?? null)
    && cart.convertedDocumentKind === document.kind
    && cart.convertedDocumentId === document.id
  )
}

/** §9.1 "Purpose binding": a quote lock never converts into an order, nor an order lock into a quote. */
function assertConversionMatchesPurpose(cart: Cart, document: ConversionDocument | null): void {
  const mismatch =
    (cart.lockPurpose === 'quote' && document?.kind === 'order') ||
    (cart.lockPurpose === 'order' && document?.kind === 'quote')
  if (!mismatch) return
  throw new CrudHttpError(409, { error: '[internal] cart_lock_purpose_mismatch', code: 'cart_lock_purpose_mismatch' })
}

const markConvertedCommand: CommandHandler<CartMarkConvertedInput, CartMarkConvertedResult> = {
  id: 'cart.markConverted',
  isUndoable: false,
  async execute(input, ctx) {
    const scope: CartLockScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    assertCheckoutAttemptInput(input.checkoutAttempt)
    const document = conversionDocumentOf(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const cart = await loadBasketCart(em, scope, input.cartId)
    if (!cart) throw notFound('[internal] cart not found')
    if (input.checkoutSessionId === undefined) warnMissingSessionBinding('cart.markConverted', cart.id, ctx)

    // §9: `locked -> converted` only; a converted cart answers the uniform 404 unless the call
    // replays its recorded conversion (D-R5-CA12). §9.1 lapsed-lock table: a holding session's
    // lapsed lock never converts.
    let replay = false
    let codeIds: string[] = []
    let lineMap: CartMarkConvertedLineMapEntry[] | undefined
    await withCartLineMutationLock(
      em,
      cart.id,
      [
        async () => {
          const now = new Date()
          if (!(await em.refresh(cart))) throw notFound('[internal] cart not found')
          if (isConversionReplay(cart, input, document)) {
            replay = true
            return
          }
          const holder = resolveReleasableHolder(cart, input)
          const requireLive = input.checkoutSessionId !== undefined
          if (requireLive && !isLockLive(cart, now)) throw notFound('[internal] cart not found')
          assertConversionMatchesPurpose(cart, document)
          if (input.lineMap !== undefined) {
            const liveLines = (await findWithDecryption(
              em,
              CartLine,
              { cartId: cart.id, deletedAt: null, tenantId: scope.tenantId, organizationId: scope.organizationId },
              {},
              scope,
            )) as CartLine[]
            lineMap = validateConversionLineMap(input.lineMap, document, new Set(liveLines.map((line) => line.id)))
          }
          codeIds = await loadConversionCodeIds(em, scope, cart.id)
          const recordIdentity = input.checkoutSessionId !== undefined && document !== null
          const affected = await em.nativeUpdate(
            Cart,
            {
              id: cart.id,
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              ...holder,
              ...(requireLive ? { lockExpiresAt: { $gt: now } } : {}),
            },
            {
              status: 'converted',
              resolvedAt: now,
              updatedAt: now,
              convertedCheckoutAttempt: holder.checkoutAttempt,
              checkoutAttempt: null,
              ...(recordIdentity ? { convertedDocumentId: document.id, convertedDocumentKind: document.kind } : {}),
            },
          )
          if (affected === 0) throw notFound('[internal] cart not found')
          await em.refresh(cart)
        },
      ],
      'cart.markConverted',
    )
    if (replay) return { cart: toCartSummary(cart), alreadyConverted: true }
    await releaseConvertedCartCodes(ctx, cart, codeIds)
    if (document?.kind === 'quote') await settleQuoteConversionApproval(ctx, em, cart, document.id)

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: cart,
      identifiers: getCartIdentifiers(cart),
      events: cartCrudEvents,
      indexer: cartCrudIndexer,
    })
    await emitCartEvent('cart.cart.converted', {
      cartId: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      checkoutSessionId: cart.checkoutSessionId ?? null,
      salesOrderId: document?.kind === 'order' ? document.id : null,
      salesQuoteId: document?.kind === 'quote' ? document.id : null,
      lineMap: lineMap ?? null,
    }, organizationEventScope(cart))

    return { cart: toCartSummary(cart) }
  },
}

registerCommand(lockCartCommand)
registerCommand(unlockCartCommand)
registerCommand(markConvertedCommand)

export { lockCartCommand, unlockCartCommand, markConvertedCommand }
