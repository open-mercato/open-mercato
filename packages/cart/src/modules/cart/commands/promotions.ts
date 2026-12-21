import { asValue } from 'awilix'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CodeReservation, Promotion, Rule } from '@open-mercato/promotions/modules/promotions/data/entities'
import type { CodeReservationResult, PromotionsService } from '@open-mercato/promotions/modules/promotions/lib/types'
import { Cart, CartLine, CartPromotionApplication } from '../data/entities'
import type { ResolvedCartRouteContext } from '../lib/routeContext'
import { assertCartActiveUnderLock, assertCartNotLocked } from '../lib/lockGuard'
import { recordBasketMutationActivity } from '../lib/cartActivity'
import { assertCartBuyerIdentity } from '../lib/customerSession'
import { resolveCartCurrencyDecimalPlaces } from '../lib/exactPricing'
import { withCartLineMutationLock } from '../lib/lineMutationLock'
import { emitCartEvent } from '../events'
import type { CartPriceChange } from '../lib/reprice'
import type { CartPromotionWarning } from '../lib/promotionContext'
import { loadCartRepriceLines, prepareCartReprice } from './cart'
import type { CartRepricePlan, CartRepriceResult } from './cart'

// Step 7.2 — §3.1a's `cart.promotions.apply` / `cart.promotions.remove`, the code
// application and reservation lifecycle. Builds on Step 7.1's `buildPromotionsEffectsPhase`
// (`lib/promotionContext.ts`) — read that file's own header comment and its sync-loop
// comment first; this file is the OTHER half of the "key design decision" documented there
// (how a just-applied code's placeholder row gets into the trigger-6 reprice's `codes`
// list before that phase ever reads `CartPromotionApplication`). Since slice CA0b both
// commands run that reprice inside their own write, under the cart lock (§8.1).
//
// Neither command is in §3.1a's undo table (only `.lines.*` and `.merge` carry undo) — read
// as deliberate, the same "not every mutation needs undo" precedent `cart.lines.update`/
// `cart.reprice` already document for themselves, not an oversight. No `undo` handler on
// either command below.

type CartPromotionsScope = { tenantId: string; organizationId: string }

const logger = createLogger('cart').child({ component: 'promotions' })

function codeReservationUnavailableError(): CrudHttpError {
  return new CrudHttpError(409, { error: '[internal] code_reservation_unavailable', code: 'code_reservation_unavailable' })
}

// Step 7.5 — adds the SAME 423-for-locked distinction every other command file in this
// module now applies (`commands/lines.ts`'s `loadMutableCart`, `commands/merge.ts`'s inline
// target-cart check), via the shared `assertCartNotLocked` helper.
//
// Also mirrors `commands/lines.ts`'s `loadMutableCart` `requireActive` check (review
// finding): both `cart.promotions.apply` and `.remove` are public write paths that a stale
// token for a converted/merged/expired cart could otherwise still reach — reserving a
// single-use/capacity-limited code against a dead cart, or repricing it, drifts its stored
// totals away from the order it became, breaking this release's own cart-equals-order
// invariant. Both call sites below require `active`.
async function loadMutableCart(
  em: EntityManager,
  scope: CartPromotionsScope,
  cartId: string,
  options: { requireActive: boolean; deferActivity: boolean },
): Promise<Cart> {
  const cart = await findOneWithDecryption(
    em,
    Cart,
    { id: cartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
    {},
    scope,
  )
  if (!cart) throw notFound('[internal] cart not found')
  assertCartNotLocked(cart)
  if (!options.deferActivity) await recordBasketMutationActivity(em, cart)
  if (options.requireActive && cart.status !== 'active' && !(options.deferActivity && cart.status === 'abandoned')) {
    throw new CrudHttpError(409, { error: '[internal] cart_not_active', code: 'cart_not_active', status: cart.status })
  }
  return cart
}

/** Code ids the cart holds before this call: a live reservation or an applied code. */
async function readReservedCodeIds(em: EntityManager, cartId: string, scope: CartPromotionsScope): Promise<Set<string>> {
  const reservations = await em.find(CodeReservation, {
    cartId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  const applications = (await findWithDecryption(
    em,
    CartPromotionApplication,
    { cartId, tenantId: scope.tenantId, organizationId: scope.organizationId },
    {},
    scope,
  )) as CartPromotionApplication[]
  return new Set([
    ...reservations.map((reservation) => reservation.codeId),
    ...applications.map((application) => application.codeId).filter((codeId): codeId is string => !!codeId),
  ])
}

/**
 * A refused or failed `cart.promotions.apply` leaves no reservation it created behind:
 * after the rollback, it releases the code unless the cart held it before this call or a
 * concurrent apply of the same code has since committed an application row for it. A
 * reservation the cart already relied on is never released.
 *
 * The committed-row check runs outside the cart lock. Accepted residual risk: when this
 * call failed while a concurrent apply of the SAME code held the lock without having
 * committed yet (only on the `cart_busy` or unexpected-error paths — an in-lock
 * `409 cart_not_active` cannot race this way, because any later holder finds the same
 * non-active cart), that apply's reservation can be released under it; its next reprice
 * then reports the code as `promotion_no_longer_valid` and the buyer re-enters it.
 */
async function releaseUnheldReservation(
  ctx: CommandRuntimeContext,
  promotionsService: PromotionsService,
  scope: CartPromotionsScope,
  cartId: string,
  codeId: string,
  reservedBeforeCall: Set<string>,
): Promise<void> {
  if (reservedBeforeCall.has(codeId)) return
  try {
    const reader = (ctx.container.resolve('em') as EntityManager).fork()
    const committed = (await findWithDecryption(
      reader,
      CartPromotionApplication,
      { cartId, codeId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      {},
      scope,
    )) as CartPromotionApplication[]
    if (committed.length > 0) return
    await promotionsService.releaseCode(codeId, cartId)
  } catch (error) {
    logger.error('cart promotion apply could not release its code reservation', { err: error, cartId, codeId })
    getTelemetryRuntime()?.reportError(error, { module: 'cart', code: 'cart.promotion_reservation_release_failed' })
  }
}

/**
 * Resolves which active, non-deleted promotion(s) a code unlocks.
 *
 * NOT `Code.promotionId` — that column does not exist (`promotions/data/entities.ts`'s
 * `Code` has no FK to `Promotion` at all). A code is linked to a promotion only indirectly,
 * through a `Rule` row of `ruleType: 'code'` whose `config.codeId` names this code
 * (`promotions/lib/rule-evaluators.ts`'s `evaluateCode`) — the SAME mechanism `evaluate()`
 * itself uses to decide whether a presented code unlocks a given promotion's rule tree.
 * This mirrors that check at lookup time rather than evaluation time: a plain cross-module
 * read of `Rule`/`Promotion` (FK-id + fetch separately, no ORM relation), the same pattern
 * this module already uses for `CatalogProduct`/`CatalogProductVariant`.
 *
 * Usually resolves to exactly one promotion; a code referenced by more than one promotion's
 * rule tree resolves to all of them (a placeholder `CartPromotionApplication` row is created
 * per promotion in that case — the entity is keyed by promotionId specifically so this is
 * representable without inventing a new column).
 */
function isPromotionWithinScheduleWindow(
  promotion: Pick<Promotion, 'startsAt' | 'endsAt'>,
  now: Date,
): boolean {
  const nowMs = now.getTime()
  if (promotion.startsAt != null) {
    const startsAtMs = promotion.startsAt instanceof Date ? promotion.startsAt.getTime() : new Date(promotion.startsAt).getTime()
    if (Number.isNaN(startsAtMs) || nowMs < startsAtMs) return false
  }
  if (promotion.endsAt != null) {
    const endsAtMs = promotion.endsAt instanceof Date ? promotion.endsAt.getTime() : new Date(promotion.endsAt).getTime()
    if (Number.isNaN(endsAtMs) || nowMs > endsAtMs) return false
  }
  return true
}

async function resolveActivePromotionsForCode(
  em: EntityManager,
  codeId: string,
  scope: CartPromotionsScope,
): Promise<Array<Pick<Promotion, 'id' | 'startsAt' | 'endsAt'>>> {
  const codeRules = await em.find(Rule, {
    ruleType: 'code',
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  const promotionIds = Array.from(
    new Set(codeRules.filter((rule) => rule.config?.codeId === codeId).map((rule) => rule.promotionId)),
  )
  if (promotionIds.length === 0) return []
  return em.find(Promotion, {
    id: { $in: promotionIds },
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    active: true,
    deletedAt: null,
  })
}

function toCommandResult(result: CartRepriceResult): CartPromotionsCommandResult {
  return {
    cart: result.cart,
    priceChanges: result.priceChanges,
    ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
  }
}

export type CartPromotionsCommandResult = {
  cart: CartRepriceResult['cart']
  priceChanges: CartPriceChange[]
  warnings?: CartPromotionWarning[]
}

// ---------------------------------------------------------------------------
// cart.promotions.apply
// ---------------------------------------------------------------------------

export type CartPromotionsApplyInput = {
  cartId: string
  tenantId: string
  organizationId: string
  /** The route-edge-resolved buyer context, forwarded to the trigger-6 reprice phases for
   * the gift-line assortment check (§6a.1b) and in-lock buyer authorization (§8.4). */
  routeContext?: ResolvedCartRouteContext
  codeString: string
}

const applyPromotionCommand: CommandHandler<CartPromotionsApplyInput, CartPromotionsCommandResult> = {
  id: 'cart.promotions.apply',
  isUndoable: false,
  async execute(input, ctx) {
    const scope: CartPromotionsScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const cart = await loadMutableCart(em, scope, input.cartId, { requireActive: true, deferActivity: Boolean(input.routeContext) })

    // Step 7.1's own convention (`commands/cart.ts`'s `cart.reprice`): register BEFORE
    // resolving `promotionsService`, since `reserveCode()`/`extendReservation()` resolve
    // their own tenant/org scope off whatever is registered under the `auth` DI token
    // (`promotions/lib/promotions-service.ts`).
    ctx.container.register({ auth: asValue({ tenantId: cart.tenantId, orgId: cart.organizationId }) })
    const promotionsService = ctx.container.resolve<PromotionsService>('promotionsService')

    const reservedBeforeCall = await readReservedCodeIds(em, cart.id, scope)

    let reserved: CodeReservationResult
    try {
      reserved = await promotionsService.reserveCode({
        codeString: input.codeString,
        cartId: cart.id,
        customerId: cart.customerId ?? null,
      })
    } catch (error) {
      if (isCrudHttpError(error) && error.status === 422 && error.body.error === 'code_requires_identified_customer') {
        const { translate } = await resolveTranslations()
        const unavailable = codeReservationUnavailableError()
        throw new CrudHttpError(unavailable.status, {
          ...unavailable.body,
          reason: 'code_requires_identified_customer',
          message: translate(
            'cart.errors.code_requires_identified_customer',
            'This code requires an account linked to a customer. Sign in with a linked account or contact support to link your account.',
          ),
        })
      }
      throw codeReservationUnavailableError()
    }

    const createdPromotionIds: string[] = []
    const locked: { plan?: CartRepricePlan; appliedAt?: Date } = {}

    // Any failure from here on — the promotion lookup, the reservation read, the refused or
    // failed locked write — releases the reservation this call created (§8.1 (c)).
    try {
      const preLockNow = new Date()
      const activePromotions = await resolveActivePromotionsForCode(em, reserved.codeId, scope)
      if (!activePromotions.some((promotion) => isPromotionWithinScheduleWindow(promotion, preLockNow))) {
        // The code itself is valid (reservation succeeded) but no active, in-window
        // promotion's rule tree references it (either unlinked or outside startsAt/endsAt).
        // Release the reservation just taken rather than leak one for a code that cannot
        // produce a discount, and report the same uniform 409. The release runs in the
        // catch below, which never releases a code the cart held before this call.
        throw codeReservationUnavailableError()
      }

      // `reserveCode()`'s own public contract (`CodeReservationResult`) carries no
      // reservation ROW id (only `codeId`/`type`) — resolved here with a direct read,
      // keyed `(codeId, cartId)` the same unique pair `code-service.ts`'s own
      // `upsertReservation` enforces, so this always finds the row `reserveCode` just
      // created or extended.
      const reservationRow = await em.findOne(CodeReservation, {
        codeId: reserved.codeId,
        cartId: cart.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      const codeReservationId = reservationRow?.id ?? null
      // Resolved before the locked transaction, so it never needs a second pooled connection.
      const currencyDecimalPlaces = await resolveCartCurrencyDecimalPlaces(ctx.container, cart)

      // §8.1 (rev 10.7, slice CA0b): the placeholder rows and the trigger-6 reprice that
      // prices them in commit together, under the same `cart:lines:<cartId>` lock
      // `cart.lock` takes, from a cart re-read under that lock. A `cart.lock` that won the
      // key first leaves this write nothing to do but answer `409 cart_not_active`.
      await withCartLineMutationLock(
        em,
        cart.id,
        [
          async () => {
            createdPromotionIds.length = 0
            await em.refresh(cart)
            if (input.routeContext) {
              assertCartBuyerIdentity(cart.customerUserId, input.routeContext.customerUserId)
              await recordBasketMutationActivity(em, cart)
            }
            assertCartActiveUnderLock(cart)
            // Capture one timestamp under the lock and reuse it for both the schedule-window
            // re-check and `prepareCartReprice` so a promotion that expires while waiting on
            // the cart lock cannot slip past admission into an empty placeholder row.
            const appliedAt = new Date()
            locked.appliedAt = appliedAt
            const promotionIds = activePromotions
              .filter((promotion) => isPromotionWithinScheduleWindow(promotion, appliedAt))
              .map((promotion) => promotion.id)
            if (promotionIds.length === 0) {
              throw codeReservationUnavailableError()
            }
            // THE KEY DESIGN DECISION (full reasoning lives on `lib/promotionContext.ts`'s
            // sync loop): the placeholder row is persisted (and flushed at this phase's
            // boundary) BEFORE the reprice phases below read `CartPromotionApplication`, so
            // the just-applied code is already in the `codes` list `evaluate()` receives.
            const existingForCode = (await findWithDecryption(
              em,
              CartPromotionApplication,
              { cartId: cart.id, codeId: reserved.codeId, tenantId: scope.tenantId, organizationId: scope.organizationId },
              {},
              scope,
            )) as CartPromotionApplication[]
            const existingPromotionIds = new Set(existingForCode.map((application) => application.promotionId))
            for (const promotionId of promotionIds) {
              // Idempotent per (cart, code) — a double-click or a replayed apply with no
              // `Idempotency-Key` must not create a second placeholder row; `reserveCode`
              // itself is already idempotent per `(code, cart)` (§Code Lifecycle).
              if (existingPromotionIds.has(promotionId)) continue
              const application = em.create(CartPromotionApplication, {
                organizationId: scope.organizationId,
                tenantId: scope.tenantId,
                cartId: cart.id,
                promotionId,
                code: input.codeString,
                codeId: reserved.codeId,
                codeType: reserved.type,
                codeReservationId,
                // This placeholder carries no effect yet (the reprice phases resolve it),
                // so there is no line to attribute it to.
                scope: 'order' as const,
                cartLineId: null,
                effect: {},
                amountNet: null,
                amountGross: null,
                appliedAt,
              })
              em.persist(application)
              createdPromotionIds.push(promotionId)
            }
          },
          async () => {
            const lines = await loadCartRepriceLines(em, cart)
            const plan = prepareCartReprice({
              em,
              container: ctx.container,
              cart,
              lines,
              input: { cartId: cart.id, tenantId: scope.tenantId, organizationId: scope.organizationId, trigger: 'promotion_applied', routeContext: input.routeContext },
              now: locked.appliedAt ?? new Date(),
              currencyDecimalPlaces,
            })
            locked.plan = plan
            await withAtomicFlush(em, plan.phases, { transaction: true, label: 'cart.promotions.apply' })
          },
        ],
        'cart.promotions.apply',
      )
    } catch (error) {
      await releaseUnheldReservation(ctx, promotionsService, scope, cart.id, reserved.codeId, reservedBeforeCall)
      throw error
    }
    const plan = locked.plan
    if (!plan) throw new Error('[internal] cart.promotions.apply finished without a reprice plan')

    for (const promotionId of createdPromotionIds) {
      await emitCartEvent('cart.promotion.applied', {
        cartId: cart.id,
        tenantId: cart.tenantId,
        organizationId: cart.organizationId,
        promotionId,
        codeId: reserved.codeId,
      })
    }
    await plan.emitSideEffects()
    return toCommandResult(plan.buildResult())
  },
}

// ---------------------------------------------------------------------------
// cart.promotions.remove
// ---------------------------------------------------------------------------

export type CartPromotionsRemoveInput = {
  cartId: string
  tenantId: string
  organizationId: string
  routeContext?: ResolvedCartRouteContext
  /** The spec's `DELETE /current/promotions/[id]` never defines what `[id]` is anywhere
   * else (checked) — this command reads it as a `promotionId`: `CartPromotionApplication`
   * is keyed by promotion, not by its own row id or by `codeId`, and a buyer-facing
   * "applied promotions" list naturally shows promotions, not internal row ids
   * (documented judgment call, Step 7.2). */
  promotionId: string
}

const removePromotionCommand: CommandHandler<CartPromotionsRemoveInput, CartPromotionsCommandResult> = {
  id: 'cart.promotions.remove',
  isUndoable: false,
  async execute(input, ctx) {
    const scope: CartPromotionsScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const cart = await loadMutableCart(em, scope, input.cartId, { requireActive: true, deferActivity: Boolean(input.routeContext) })
    // Resolved before the locked transaction, so it never needs a second pooled connection.
    const currencyDecimalPlaces = await resolveCartCurrencyDecimalPlaces(ctx.container, cart)

    const removed: { codeIds: string[]; giftLines: CartLine[]; plan?: CartRepricePlan } = { codeIds: [], giftLines: [] }

    // §8.1 (rev 10.7, slice CA0b): the application rows, the gift-line deletion and the
    // trigger-6 reprice all run from a cart re-read under the `cart:lines:<cartId>` lock and
    // commit together, so a `cart.lock` can never snapshot totals with the gift line still
    // priced and then see it deleted. A lock that won the key first leaves this removal
    // nothing to do but answer `409 cart_not_active`: nothing written, released or emitted.
    await withCartLineMutationLock(
      em,
      cart.id,
      [
        async () => {
          await em.refresh(cart)
          if (input.routeContext) {
            assertCartBuyerIdentity(cart.customerUserId, input.routeContext.customerUserId)
            await recordBasketMutationActivity(em, cart)
          }
          assertCartActiveUnderLock(cart)
          const applications = (await findWithDecryption(
            em,
            CartPromotionApplication,
            { cartId: cart.id, promotionId: input.promotionId, tenantId: scope.tenantId, organizationId: scope.organizationId },
            {},
            scope,
          )) as CartPromotionApplication[]
          // Mirrors `cart.lines.remove`'s own "already idempotent in effect" treatment
          // (`commands/lines.ts`): removing a promotion that was never applied, or was
          // already removed, 404s the same as removing a line that never existed.
          if (applications.length === 0) throw notFound('[internal] promotion not applied to this cart')
          removed.codeIds = Array.from(
            new Set(applications.map((application) => application.codeId).filter((id): id is string => !!id)),
          )
          // §6a's gift-line convention: a removed promotion's gift line cannot survive the
          // removal, and it is deleted in the same locked transaction as the application.
          removed.giftLines = (await findWithDecryption(
            em,
            CartLine,
            { cartId: cart.id, origin: 'promotion', promotionId: input.promotionId, deletedAt: null, tenantId: scope.tenantId, organizationId: scope.organizationId },
            {},
            scope,
          )) as CartLine[]
          const deletedAt = new Date()
          for (const application of applications) em.remove(application)
          for (const giftLine of removed.giftLines) giftLine.deletedAt = deletedAt
        },
        async () => {
          const lines = await loadCartRepriceLines(em, cart)
          const plan = prepareCartReprice({
            em,
            container: ctx.container,
            cart,
            lines,
            input: { cartId: cart.id, tenantId: scope.tenantId, organizationId: scope.organizationId, trigger: 'promotion_removed', routeContext: input.routeContext },
            now: new Date(),
            currencyDecimalPlaces,
          })
          removed.plan = plan
          await withAtomicFlush(em, plan.phases, { transaction: true, label: 'cart.promotions.remove' })
        },
      ],
      'cart.promotions.remove',
    )
    const plan = removed.plan
    if (!plan) throw new Error('[internal] cart.promotions.remove finished without a reprice plan')

    // Cross-module side effect — only after the local commit: releasing a reservation on
    // `promotions`' own state before the local transaction commits would leave the two
    // modules inconsistent if the write rolled back (code released, promotion still applied).
    if (removed.codeIds.length > 0) {
      ctx.container.register({ auth: asValue({ tenantId: cart.tenantId, orgId: cart.organizationId }) })
      const promotionsService = ctx.container.resolve<PromotionsService>('promotionsService')
      // §6: "release happens by cartId on cart expiry, abandonment or code removal."
      for (const codeId of removed.codeIds) {
        await promotionsService.releaseCode(codeId, cart.id)
      }
    }

    for (const giftLine of removed.giftLines) {
      await emitCartEvent('cart.line.removed', {
        id: giftLine.id,
        cartId: giftLine.cartId,
        organizationId: giftLine.organizationId,
        tenantId: giftLine.tenantId,
      })
    }
    await emitCartEvent('cart.promotion.removed', {
      cartId: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      promotionId: input.promotionId,
    })
    await plan.emitSideEffects()
    return toCommandResult(plan.buildResult())
  },
}

registerCommand(applyPromotionCommand)
registerCommand(removePromotionCommand)

export { applyPromotionCommand, removePromotionCommand }
