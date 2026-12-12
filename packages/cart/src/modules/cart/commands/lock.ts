import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { E } from '#generated/entities.ids.generated'
import { Cart } from '../data/entities'
import type { CartLockPurpose } from '../data/entities'
import { recordBasketMutationActivity } from '../lib/cartActivity'
import type { ResolvedCartRouteContext } from '../lib/routeContext'
import { resolveCartCurrencyDecimalPlaces } from '../lib/exactPricing'
import { withCartLineMutationLock } from '../lib/lineMutationLock'
import { resolveCartLockTimeoutMs } from '../lib/sweepConfig'
import { assertCartNotLocked } from '../lib/lockGuard'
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
 * §9.1: the lock holder. Release 5 matches the checkout session alone; the attempt fence
 * (D-R5-CA14) adds `checkoutAttempt` here and in `lockHolderWhere`.
 */
function isLockHeldBy(cart: Pick<Cart, 'status' | 'checkoutSessionId'>, checkoutSessionId: string): boolean {
  return cart.status === 'locked' && cart.checkoutSessionId === checkoutSessionId
}

function lockHolderWhere(checkoutSessionId: string) {
  return { status: 'locked' as const, checkoutSessionId }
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
   * The route-edge-resolved buyer context, when the caller has one on hand — forwarded
   * verbatim to `cart.reprice`'s own dispatch below, exactly like `cart.merge`'s own
   * `routeContext` field. Optional for the same reason `CartRepriceInput.routeContext` and
   * every non-storefront command input in this module leave it optional (§6a.4: a `pos`/
   * `pay_link`/`agent`/`api` cart never resolves one at all) — there is no real caller yet
   * to enforce "a storefront cart's lock caller must always supply one" against, so this
   * step does not add that assertion speculatively (unlike `commands/lines.ts`'s
   * `assertStorefrontHasRouteContext`, which protects an EXISTING, exercised call path).
   */
  routeContext?: ResolvedCartRouteContext
  /** §9.1 (rev 10 — C1): lock lifetime, `MIN_LOCK_TTL_MS..MAX_LOCK_TTL_MS`; default `resolveCartLockTimeoutMs()`. */
  lockTtlMs?: number
  /**
   * §9.1 (rev 10.1 — D-R5-CA3): persisted as `lock_purpose` by a fresh lock; an extend keeps
   * the stored purpose. Default `'order'`.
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
  /** `true` when this call extended the session's live lock; `false` for a fresh lock. */
  extended: boolean
}

const TERMINAL_LOCK_STATUSES = new Set(['merged', 'expired', 'converted'])

type LockAcquisitionSource =
  | { status: 'active' }
  | (ReturnType<typeof lockHolderWhere> & { lockExpiresAt: { $lte: Date } })

function cartNotActive(status: string): CrudHttpError {
  return new CrudHttpError(409, { error: '[internal] cart_not_active', code: 'cart_not_active', status })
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
function assertFreshLockable(cart: Cart, checkoutSessionId: string, now: Date): void {
  if (TERMINAL_LOCK_STATUSES.has(cart.status)) throw cartNotActive(cart.status)
  if (cart.status !== 'locked') return
  if (!isLockHeldBy(cart, checkoutSessionId)) assertCartNotLocked(cart)
  if (isLockLive(cart, now)) throw cartLockConflict()
}

/** §9.1 losing acquisition (rev 10.4 — D-R5-CA17): answered by the row the re-read finds. */
async function refuseLostLockAcquisition(em: EntityManager, cart: Cart, checkoutSessionId: string): Promise<never> {
  if (!(await em.refresh(cart))) throw notFound('[internal] cart not found')
  if (TERMINAL_LOCK_STATUSES.has(cart.status)) throw cartNotActive(cart.status)
  if (cart.status === 'locked' && !isLockHeldBy(cart, checkoutSessionId)) assertCartNotLocked(cart)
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
  checkoutSessionId: string,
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
        if (!isLockHeldBy(cart, checkoutSessionId) || !isLockLive(cart, now)) return
        const affected = await em.nativeUpdate(
          Cart,
          {
            id: cart.id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            ...lockHolderWhere(checkoutSessionId),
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
  })
  return true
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

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const cart = await loadBasketCart(em, scope, input.cartId)
    if (!cart) throw notFound('[internal] cart not found')
    if (input.extendOnly) {
      if (await extendLiveLock(em, cart, scope, input.checkoutSessionId, lockTtlMs)) return extendedLockResult(cart)
      throw cartLockLost()
    }
    if (isLockHeldBy(cart, input.checkoutSessionId) && isLockLive(cart, new Date())) {
      if (await extendLiveLock(em, cart, scope, input.checkoutSessionId, lockTtlMs)) return extendedLockResult(cart)
    }
    assertFreshLockable(cart, input.checkoutSessionId, new Date())
    const purpose: CartLockPurpose = input.purpose === 'quote' ? 'quote' : 'order'
    // Resolved before the locked transaction, so it never needs a second pooled connection.
    const currencyDecimalPlaces = await resolveCartCurrencyDecimalPlaces(ctx.container, cart)

    // §9/§6a.2/§6a.5/D-R4-22: forces a whole-cart re-price AND (via `prepareCartReprice`'s
    // `runWholeCartRevisibilityPass`) the whole-cart re-visibility pass, with a
    // freshly-resolved buyer context, BEFORE this command ever checks for a still-flagged line.
    const repriceInput: CartRepriceInput = {
      cartId: input.cartId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      trigger: 'lock',
      routeContext: input.routeContext,
    }
    // Taken again once the lock is held, so a wait for the lock never shortens the lock's TTL.
    let now = new Date()
    let lockedFrom: LockAcquisitionSource = { status: 'active' }
    const locked: { plan?: CartRepricePlan; hasUnavailableLines: boolean } = { hasUnavailableLines: false }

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
          assertFreshLockable(cart, input.checkoutSessionId, now)
          if (cart.status === 'abandoned') await recordBasketMutationActivity(em, cart, now)
          lockedFrom =
            cart.status === 'locked'
              ? { ...lockHolderWhere(input.checkoutSessionId), lockExpiresAt: { $lte: now } }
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
          // Compare-and-set on the status read under the lock (`active`, or this holder's lapsed
          // lock): a writer that changes status without this lock still cannot be overwritten.
          // A lost race rolls the whole attempt back, re-price included, and emits nothing.
          const lockExpiresAt = new Date(now.getTime() + lockTtlMs)
          const affected = await em.nativeUpdate(
            Cart,
            { id: cart.id, tenantId: scope.tenantId, organizationId: scope.organizationId, ...lockedFrom },
            { status: 'locked', lockedAt: now, lockExpiresAt, checkoutSessionId: input.checkoutSessionId, lockPurpose: purpose },
          )
          if (affected === 0) await refuseLostLockAcquisition(em, cart, input.checkoutSessionId)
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
    await emitCartEvent('cart.lock.acquired', {
      cartId: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      checkoutSessionId: cart.checkoutSessionId,
    })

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

const sessionBindingLogger = createLogger('cart')
const warnedSessionBindingCallers = new Set<string>()

/** The first stack frame under `modules/<id>/` outside the cart module names the caller. */
export function resolveSessionBindingCaller(stack: string | undefined): string {
  for (const frame of (stack ?? '').split('\n').slice(1)) {
    const match = /[\\/]modules[\\/]([a-z0-9_]+)[\\/]/.exec(frame)
    if (match && match[1] !== 'cart') return match[1]
  }
  return 'unknown'
}

function warnMissingSessionBinding(commandId: string, cartId: string): void {
  const callerModule = resolveSessionBindingCaller(new Error().stack)
  const key = `${commandId}:${callerModule}`
  if (warnedSessionBindingCallers.has(key)) return
  warnedSessionBindingCallers.add(key)
  sessionBindingLogger.warn('cart.session_binding.missing', {
    event: 'cart.session_binding.missing',
    command: commandId,
    callerModule,
    cartId,
  })
}

/**
 * The holder a release or conversion may act on: a present id must hold the lock; an omitted
 * id keeps the Release 4 behaviour and acts on whatever session holds it.
 */
function resolveReleasableHolder(cart: Cart, checkoutSessionId: string | undefined): { status: 'locked'; checkoutSessionId: string | null } {
  if (cart.status !== 'locked') throw notFound('[internal] cart not found')
  if (checkoutSessionId !== undefined && !isLockHeldBy(cart, checkoutSessionId)) throw notFound('[internal] cart not found')
  return { status: 'locked', checkoutSessionId: cart.checkoutSessionId ?? null }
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
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const cart = await loadBasketCart(em, scope, input.cartId)
    if (!cart) throw notFound('[internal] cart not found')
    if (input.checkoutSessionId === undefined) warnMissingSessionBinding('cart.unlock', cart.id)

    // §9.1 lapsed-lock table: a lapsed lock not yet swept unlocks, as the sweeper would.
    await withCartLineMutationLock(
      em,
      cart.id,
      [
        async () => {
          const now = new Date()
          if (!(await em.refresh(cart))) throw notFound('[internal] cart not found')
          const holder = resolveReleasableHolder(cart, input.checkoutSessionId)
          const affected = await em.nativeUpdate(
            Cart,
            { id: cart.id, tenantId: scope.tenantId, organizationId: scope.organizationId, ...holder },
            { status: 'active', lockedAt: null, lockExpiresAt: null, checkoutSessionId: null, lockPurpose: null, updatedAt: now },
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
    })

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
} & CartSessionBindingInput

export type CartMarkConvertedResult = { cart: CartSummary }

/** §9.1 "Purpose binding": a quote lock never converts into an order, nor an order lock into a quote. */
function assertConversionMatchesPurpose(cart: Cart, input: CartMarkConvertedInput): void {
  const mismatch =
    (cart.lockPurpose === 'quote' && input.salesOrderId !== undefined) ||
    (cart.lockPurpose === 'order' && input.salesQuoteId !== undefined)
  if (!mismatch) return
  throw new CrudHttpError(409, { error: '[internal] cart_lock_purpose_mismatch', code: 'cart_lock_purpose_mismatch' })
}

const markConvertedCommand: CommandHandler<CartMarkConvertedInput, CartMarkConvertedResult> = {
  id: 'cart.markConverted',
  isUndoable: false,
  async execute(input, ctx) {
    const scope: CartLockScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const cart = await loadBasketCart(em, scope, input.cartId)
    if (!cart) throw notFound('[internal] cart not found')
    if (input.checkoutSessionId === undefined) warnMissingSessionBinding('cart.markConverted', cart.id)

    // §9: `locked -> converted` only, so a converted cart (a repeated call included) is the
    // uniform 404. §9.1 lapsed-lock table: a holding session's lapsed lock never converts.
    await withCartLineMutationLock(
      em,
      cart.id,
      [
        async () => {
          const now = new Date()
          if (!(await em.refresh(cart))) throw notFound('[internal] cart not found')
          const holder = resolveReleasableHolder(cart, input.checkoutSessionId)
          const requireLive = input.checkoutSessionId !== undefined
          if (requireLive && !isLockLive(cart, now)) throw notFound('[internal] cart not found')
          assertConversionMatchesPurpose(cart, input)
          const affected = await em.nativeUpdate(
            Cart,
            {
              id: cart.id,
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              ...holder,
              ...(requireLive ? { lockExpiresAt: { $gt: now } } : {}),
            },
            { status: 'converted', resolvedAt: now, updatedAt: now },
          )
          if (affected === 0) throw notFound('[internal] cart not found')
          await em.refresh(cart)
        },
      ],
      'cart.markConverted',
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
    await emitCartEvent('cart.cart.converted', {
      cartId: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
    })

    return { cart: toCartSummary(cart) }
  },
}

registerCommand(lockCartCommand)
registerCommand(unlockCartCommand)
registerCommand(markConvertedCommand)

export { lockCartCommand, unlockCartCommand, markConvertedCommand }
