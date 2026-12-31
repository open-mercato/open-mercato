import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { ensureSameScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError, badRequest, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { compareDecimals } from '@open-mercato/shared/lib/decimal'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { E } from '#generated/entities.ids.generated'

import { CatalogProduct } from '@open-mercato/core/modules/catalog/data/entities'
import { deriveQuantityRules } from '@open-mercato/availability/modules/availability/lib/quantityRules'
import type { QuantityRulePolicy } from '@open-mercato/availability/modules/availability/lib/quantityRules'
import type { PolicyResolutionService } from '@open-mercato/availability/modules/availability/lib/policyResolution'

import { MAX_CART_LINE_QUANTITY } from '../data/validators'
import { addCartQuantities, assertCartQuantity, toWritableCartQuantity } from '../lib/quantity'
import { Cart, CartLine, CartMergeLog } from '../data/entities'
import type { CartMergeActorType, CartMergeLineDisposition, CartMergeOutcomeEntry, CartMergeStrategy } from '../data/entities'
import { assertCartTokenHashUnchanged, generateCartToken, hashCartToken } from '../lib/token'
import { shouldEnforceAssortmentScope } from '../lib/routeContext'
import type { ResolvedCartRouteContext } from '../lib/routeContext'
import { cartVisibilityKey, evaluateCartVisibility, isVisible } from '../lib/visibility'
import type { CartVisibilityResult } from '../lib/visibility'
import { assertCartNotLocked } from '../lib/lockGuard'
import { CartLineMutationLockTimeoutError, withCartLineMutationLock } from '../lib/lineMutationLock'
import { recordBasketMutationActivity } from '../lib/cartActivity'
import { resolveCustomerSessionUserId } from '../lib/customerSession'
import { assertCartCurrencyUnchanged, resolveCartCurrencyDecimalPlaces } from '../lib/exactPricing'
import { releaseCartCodeReservations } from '../lib/sweepers'
import { withdrawAndClearCartApproval } from '../lib/approvalLifecycle'
import type { CartCodeServiceLike } from '../lib/sweepers'
import { emitCartEvent } from '../events'
import { loadCartRepriceLines, prepareCartReprice } from './cart'
import type { CartRepriceInput, CartRepricePlan, CartRepriceResult } from './cart'
import { emitVisibilityRejectedEvent, toCartLineSnapshot } from './lines'
import type { CartLineSnapshot } from './lines'

// Step 7.3 — §7.1's merge policy (five login situations, rows 1-5; the sixth row,
// "Proposal accepted -> manual", is §7a's seam and explicitly out of Release 4 scope per
// PLAN.md's own Phase 4 note). `CartMergeLog` (§4.4) and ONE shared restore function,
// reached from two entry points: `cart.merge`'s own generic `undo` (the platform's
// command-undo-log mechanism, keyed to a specific `logEntry`) and the standalone,
// buyer-facing `cart.mergeUndo` command (keyed to "whatever this cart's most recent
// still-in-window merge was" — a buyer calling `POST /current/undo-merge` has no
// `logEntry` to hand over). That single shared function is `restoreCartMerge` below — the
// PLAN.md row's own title ("merge policy, merge log and single restore function") names
// exactly this.
//
// Step 7.4 — §6a.5's merge-time re-visibility pass, built in `buildMergeOutcome` below: every
// INCOMING source line (rows 3-5's union/sum/conflict pass only — rows 1/2, adopt/keep_target,
// never call `buildMergeOutcome` at all, since no line is newly admitted into a DIFFERENT cart
// by either of those rows) is re-checked against the survivor cart's freshly-resolved
// assortment scope BEFORE it is persisted or summed into a match. A failing line is REJECTED
// (`disposition: 'rejected'`, `targetLineId: null`, `reason: 'product_unavailable'`) — never
// admitted, never silently dropped (§6a.5). `CartMergeLineDisposition`/`CartMergeOutcomeEntry`
// already admitted `'rejected'` since Step 7.3 (deliberately left unreachable until this step).

const CART_LINE_ENTITY_ID = E.cart.cart_line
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
const cartLineCrudIndexer: CrudIndexerConfig<CartLine> = { entityType: CART_LINE_ENTITY_ID }

type CartMergeScope = { tenantId: string; organizationId: string }

function getCartIdentifiers(cart: Cart) {
  return { id: cart.id, organizationId: cart.organizationId, tenantId: cart.tenantId }
}

function getCartLineIdentifiers(line: CartLine) {
  return { id: line.id, organizationId: line.organizationId, tenantId: line.tenantId }
}

// ---------------------------------------------------------------------------
// Shared: `(product_id, variant_id, configuration_hash)` matching — the same key
// `cart_lines_unique_line_key` encodes (§4.2), minus `promotion_id` (gift lines are
// excluded from this pass entirely — see `filterCustomerLines` below).
// ---------------------------------------------------------------------------

/** Deep-equality on `configuration`, canonicalizing key order — mirrors
 * `commands/lines.ts`'s identically-named helper exactly (duplicated at this file's own
 * small scope per this module's established precedent: `lib/reprice.ts`, `lib/cartView.ts`
 * and `lib/idempotency.ts` all duplicate this same pair of tiny functions rather than
 * exporting lines.ts's private ones). */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function buildLineMatchKey(productId: string, variantId: string | null, configuration: Record<string, unknown> | null): string {
  return `${productId}:${variantId ?? ''}:${canonicalJson(configuration ?? null)}`
}

/** Only `origin: 'customer'` lines ever participate in the §7.1 policy decision or the
 * union/sum/conflict pass. A `origin: 'promotion'` (gift) line is evaluator OUTPUT, never
 * "the buyer's" content (§4.2) — §7.1's table never names a gift-line disposition, and
 * the task brief is explicit: a source gift line is simply dropped from the union with no
 * disposition needed, since the target's own mandatory post-merge re-price (§7.3)
 * regenerates its own gifts from scratch for the new buyer context regardless. This
 * applies to BOTH carts: a target cart's existing gift lines don't count toward "target
 * non-empty" either (an all-gift cart is, for merge-policy purposes, empty). */
function filterCustomerLines(lines: CartLine[]): CartLine[] {
  return lines.filter((line) => line.origin === 'customer' && line.deletedAt == null)
}

// ---------------------------------------------------------------------------
// Shared: quantity-rule max-cap resolution (§7.1 row 4's "capped at maxOrderQuantity")
// ---------------------------------------------------------------------------

function tryResolvePolicyResolutionService(container: { resolve: <T = unknown>(name: string) => T }): PolicyResolutionService | null {
  try {
    return container.resolve<PolicyResolutionService>('policyResolutionService') ?? null
  } catch {
    return null
  }
}

/** Batched, mirroring `commands/lines.ts`'s `bulkAddLinesCommand` own policy-resolution
 * batching: one product fetch + one `resolveMany` call for every matched (sum/cap
 * candidate) pair, never one query per line. */
async function resolveMaxOrderQuantities(
  em: EntityManager,
  container: { resolve: <T = unknown>(name: string) => T },
  scope: CartMergeScope,
  storeId: string | null,
  lines: CartLine[],
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>()
  if (lines.length === 0) return result

  const productIds = Array.from(new Set(lines.map((line) => line.productId)))
  const products = (await findWithDecryption(
    em,
    CatalogProduct,
    { id: { $in: productIds }, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    {},
    scope,
  )) as CatalogProduct[]
  const productsById = new Map(products.map((product) => [product.id, product]))

  const resolver = tryResolvePolicyResolutionService(container)
  const policies: QuantityRulePolicy[] = resolver
    ? await resolver.resolveMany(
        em,
        lines.map((line) => ({ tenantId: scope.tenantId, organizationId: scope.organizationId, storeId, productId: line.productId, variantId: line.variantId ?? null })),
      )
    : lines.map(() => null)

  lines.forEach((line, index) => {
    const product = productsById.get(line.productId)
    if (!product) {
      result.set(line.id, null)
      return
    }
    const rules = deriveQuantityRules(policies[index] ?? null, product)
    result.set(line.id, rules.maxOrderQuantity)
  })
  return result
}

// ---------------------------------------------------------------------------
// §4.4's `outcome` reversibility — THE KEY DESIGN DECISION for this step.
// ---------------------------------------------------------------------------
//
// `POST /current/undo-merge` must restore the PRE-merge state exactly, within 15 minutes.
// For a `summed`/`capped` disposition, undoing it means decrementing the target line's
// quantity back to what it was — and the exported, spec-frozen `CartMergeOutcomeEntry`
// shape (`{ sourceLineId, targetLineId, disposition, reason? }`, §4.4 "shape fixed in
// rev 7") carries no before/after quantity to reverse by.
//
// Chosen mechanism (option (a) from the task brief): extend the STORED `outcome` jsonb
// payload with one additional, optional field — `previousTargetQuantity` — on top of the
// exported `CartMergeOutcomeEntry` shape, rather than inventing a parallel column.
// `CartMergeLog.outcome` is declared `outcome!: CartMergeOutcomeEntry[]` in
// `data/entities.ts`, but that is a TypeScript annotation over a `jsonb` column with no
// runtime schema enforcement — a `StoredMergeOutcomeEntry[]` (a structural SUBTYPE of
// `CartMergeOutcomeEntry[]`, adding one optional field) satisfies that property's type
// exactly and persists the extra field in the same JSON blob at zero migration cost. The
// exported `CartMergeOutcomeEntry` type itself is untouched — nothing outside this file
// (or a future Step 7.4) ever needs to know the extra field exists.
//
// For a `merged` (union/conflict) disposition, no quantity data is needed at all: the
// target line did not exist before the merge, so undo is simply "delete this target line
// id" — inferred directly from the disposition, not from any stored field.
export type StoredMergeOutcomeEntry = CartMergeOutcomeEntry & {
  /** Only meaningful for `disposition: 'summed' | 'capped'` — the target line's own
   * quantity (as the numeric-string column convention this module uses throughout)
   * immediately BEFORE this merge changed it. Absent/`null` for every other disposition. */
  previousTargetQuantity?: string | null
}

/** The pre-merge buyer-identity snapshot of the cart that ADOPTION (§7.1 row 1, strategy
 * `'replace'`) reassigns ownership of — needed so `cart.mergeUndo` can reverse the
 * reassignment exactly. Stored inside `CartMergeLog.sourceSnapshot` (declared `unknown` in
 * `data/entities.ts` — no exported type to respect, so extending its runtime shape here is
 * free) rather than a new column, alongside the full pre-merge source lines §4.4 already
 * requires that column to carry. */
export type SurvivorBuyerContextSnapshot = {
  customerId: string | null
  customerIds: string[] | null
  customerUserId: string | null
  customerGroupIds: string[]
  priceKindId: string | null
  buyerDigest: string
}

export type StoredSourceSnapshot = {
  lines: CartLineSnapshot[]
  /** Present only when `strategy === 'replace'` (adoption). */
  survivorBuyerContextBefore?: SurvivorBuyerContextSnapshot | null
}

function normalizeSourceSnapshot(raw: unknown): StoredSourceSnapshot {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'lines' in (raw as Record<string, unknown>)) {
    const candidate = raw as { lines?: unknown; survivorBuyerContextBefore?: unknown }
    return {
      lines: Array.isArray(candidate.lines) ? (candidate.lines as CartLineSnapshot[]) : [],
      survivorBuyerContextBefore: (candidate.survivorBuyerContextBefore as SurvivorBuyerContextSnapshot | null | undefined) ?? null,
    }
  }
  // Defensive fallback — a bare array is not a shape this file ever writes, but guards
  // against a hand-authored or future-format row that is.
  return { lines: Array.isArray(raw) ? (raw as CartLineSnapshot[]) : [], survivorBuyerContextBefore: null }
}

// ---------------------------------------------------------------------------
// cart.merge
// ---------------------------------------------------------------------------

export type CartMergeInput = {
  /** The cart addressed by the buyer's current token. */
  targetCartId: string
  tenantId: string
  organizationId: string
  /** Identifies the SOURCE (guest) cart — the only thing that can, since it has no
   * session of its own (documented judgment call on the public body shape, §10's route
   * table never states one — see `data/validators.ts`'s `cartMergeRequestSchema`). */
  sourceToken: string
  /** SHA-256 digest of the `X-Cart-Token` the route resolved `targetCartId` with — re-checked
   * under both carts' locks, so a target token rotated in between gets the no-oracle 404. */
  targetTokenHash?: string
  /** Always supplied on this step's one calling path (`POST /current/merge`, always a
   * storefront route) — used for the ADOPT case's ownership reassignment, the merge log's
   * `merged_by_actor_*` attribution, and the post-merge mandatory re-price dispatch. */
  routeContext: ResolvedCartRouteContext
}

export type CartMergeSummary = {
  strategy: CartMergeStrategy
  mergeLogId: string
  /** `true` exactly when §7.1 row 1 (adopt) fired — the SURVIVING cart is the former
   * SOURCE (guest) cart, not the session's original target. */
  adopted: boolean
  counts: { merged: number; summed: number; capped: number; declined: number; rejected: number }
  /** The same `CartMergeOutcomeEntry[]` the log persists, minus the internal
   * `previousTargetQuantity` reversibility field — "derive it from the same array you are
   * already building for the log, don't invent a parallel structure" (task brief). */
  lines: CartMergeOutcomeEntry[]
}

export type CartMergeResult = {
  cart: CartRepriceResult['cart']
  /** The rotated plaintext token for the SURVIVING cart (§8.3: "rotated on merge and on
   * adoption" — read here as: rotated for the cart that ends up being the live one after
   * ANY `cart.merge` call, not only the adoption sub-case; see this command's own
   * `generateCartToken()` call site for the full reasoning). Appears here, and only here,
   * same "token appears once" convention `cart.create` already follows. */
  token: string
  mergeSummary: CartMergeSummary
  priceChanges: CartRepriceResult['priceChanges']
  warnings?: CartRepriceResult['warnings']
}

type MergeLineFields = {
  outcome: StoredMergeOutcomeEntry[]
  newLines: CartLine[]
  updatedLineIds: string[]
}

/**
 * The combined §7.1 rows 3-5 pass over every SOURCE customer-origin line: a target match
 * (by `(productId, variantId, configuration)`, the same key `cart_lines_unique_line_key`
 * encodes minus `promotion_id`) is summed (capped at `maxOrderQuantity` when a limit
 * applies); no match — whether because the line is genuinely disjoint (row 3) or because
 * it shares a product+variant with a target line but differs on configuration (row 5's
 * "conflict") — creates a brand-new target line. Both of those "no match" cases produce
 * the IDENTICAL mechanical outcome (a new line, disposition `'merged'`); the spec's rows 3
 * and 5 differ only in WHY no match occurred, not in what the merge does about it, so this
 * pass does not need two code paths for them.
 *
 * Step 7.4 — §6a.5: `visibility` is checked FIRST, before a source line is even matched
 * against a target line — a line can fail visibility even when it would otherwise just sum
 * into a matching target line (the task brief's own example), so the match/sum logic below
 * never runs for a rejected line at all. A rejected line produces NO target line and NO
 * quantity change to any existing one; its own outcome entry carries `targetLineId: null`
 * and `reason: 'product_unavailable'`, same shape `CartMergeOutcomeEntry.reason?` already
 * exists for. `visibility` is precomputed by the caller via ONE batched
 * `evaluateCartVisibility` call (never per-line) — this function stays a plain, synchronous
 * classifier, with no `em` read of its own, so it is free to run outside `withAtomicFlush`
 * alongside the rest of this file's existing pre-flush line-building logic.
 */
function buildMergeOutcome(
  em: EntityManager,
  sourceLines: CartLine[],
  targetLines: CartLine[],
  maxQuantityBySourceLineId: Map<string, number | null>,
  survivorCart: Cart,
  startingLineNumber: number,
  visibility: CartVisibilityResult,
): MergeLineFields {
  const targetByKey = new Map<string, CartLine>()
  for (const line of targetLines) {
    targetByKey.set(buildLineMatchKey(line.productId, line.variantId ?? null, line.configuration ?? null), line)
  }

  const outcome: StoredMergeOutcomeEntry[] = []
  const newLines: CartLine[] = []
  const updatedLineIds: string[] = []
  let nextLineNumber = startingLineNumber

  for (const sourceLine of sourceLines) {
    const visibilityRef = { productId: sourceLine.productId, variantId: sourceLine.variantId ?? null }
    const visible = isVisible(visibility.get(cartVisibilityKey(visibilityRef)) ?? 'unavailable')
    if (!visible) {
      outcome.push({
        sourceLineId: sourceLine.id,
        targetLineId: null,
        disposition: 'rejected',
        reason: 'product_unavailable',
      })
      continue
    }

    const key = buildLineMatchKey(sourceLine.productId, sourceLine.variantId ?? null, sourceLine.configuration ?? null)
    const matched = targetByKey.get(key)

    if (!matched) {
      const targetLineId = randomUUID()
      const newLine = em.create(CartLine, {
        id: targetLineId,
        organizationId: survivorCart.organizationId,
        tenantId: survivorCart.tenantId,
        cartId: survivorCart.id,
        lineNumber: nextLineNumber,
        productId: sourceLine.productId,
        variantId: sourceLine.variantId ?? null,
        sku: sourceLine.sku ?? null,
        name: sourceLine.name,
        optionValues: sourceLine.optionValues ?? null,
        quantity: assertCartQuantity(sourceLine.quantity, { allowZero: true }),
        quantityUnit: sourceLine.quantityUnit ?? null,
        uomSnapshot: sourceLine.uomSnapshot ?? null,
        unitPriceNet: sourceLine.unitPriceNet ?? null,
        unitPriceGross: sourceLine.unitPriceGross ?? null,
        taxRate: sourceLine.taxRate ?? null,
        priceKindId: sourceLine.priceKindId ?? null,
        priceRowId: sourceLine.priceRowId ?? null,
        priceTierMinQuantity: sourceLine.priceTierMinQuantity ?? null,
        pricedAt: sourceLine.pricedAt,
        lineTotals: sourceLine.lineTotals,
        discountTotalNet: sourceLine.discountTotalNet ?? null,
        promotionId: null,
        origin: 'customer' as const,
        // Preserved rather than reset — honest carry-over of the line's last-known state.
        // This line already passed THIS merge's own §6a.5 visibility check above (the
        // `continue` on rejection means execution never reaches here for a failing line);
        // any pre-existing flag was set by an UNRELATED check and is left for the next
        // §6a.2 whole-cart pass (trigger 2) to resolve, same as any other line's.
        flagState: sourceLine.flagState ?? null,
        configuration: sourceLine.configuration ?? null,
        // Preserved rather than reset so line attribution survives a merge unchanged
        // (assisted-selling §6.7: a rep/ai_agent/buyer line keeps its original actor).
        addedByActorType: sourceLine.addedByActorType,
        addedByActorId: sourceLine.addedByActorId ?? null,
        metadata: sourceLine.metadata ?? null,
      })
      nextLineNumber += 1
      newLines.push(newLine)
      outcome.push({ sourceLineId: sourceLine.id, targetLineId, disposition: 'merged' })
      continue
    }

    const previousTargetQuantity = matched.quantity
    const summedQuantity = addCartQuantities(matched.quantity, sourceLine.quantity)
    const maxQuantity = Math.min(maxQuantityBySourceLineId.get(sourceLine.id) ?? MAX_CART_LINE_QUANTITY, MAX_CART_LINE_QUANTITY)
    const capped = compareDecimals(summedQuantity, maxQuantity) > 0
    matched.quantity = toWritableCartQuantity(capped ? maxQuantity : summedQuantity)
    updatedLineIds.push(matched.id)
    outcome.push({
      sourceLineId: sourceLine.id,
      targetLineId: matched.id,
      disposition: capped ? 'capped' : 'summed',
      previousTargetQuantity,
    })
  }

  return { outcome, newLines, updatedLineIds }
}

function assertMergeScope(sessionCart: Cart, guestCart: Cart, storeId: string): void {
  if (
    sessionCart.storeId !== storeId ||
    guestCart.storeId !== sessionCart.storeId ||
    guestCart.currencyCode !== sessionCart.currencyCode
  ) {
    throw new CrudHttpError(400, { error: '[internal] cart_merge_scope_mismatch', code: 'cart_merge_scope_mismatch' })
  }
}

/**
 * §8.4 (D-R5-21): a `sourceToken` that names an identified basket of another buyer is the same
 * `404` as an unknown token, so nothing is merged into, adopted from or summed out of it. A
 * guest source (`customerUserId` null) stays token-only.
 */
function assertSourceCartOwnedByRequester(guestCart: Cart, requesterCustomerUserId: string | null): void {
  if (guestCart.customerUserId && guestCart.customerUserId !== requesterCustomerUserId) {
    throw notFound('[internal] source cart not found')
  }
}

/**
 * §8.4 (D-R5-21): the route edge bound the session cart to the requester before the command
 * ran. Re-checked on the row re-read under the cart locks, so a basket another buyer's login
 * identified meanwhile is not merged into, restored or re-tokened for this request.
 */
function assertSessionCartOwnedByRequester(sessionCart: Cart, requesterCustomerUserId: string | null): void {
  if (sessionCart.customerUserId && sessionCart.customerUserId !== requesterCustomerUserId) {
    throw notFound('[internal] cart not found')
  }
}

function assertMergeableCartStates(sessionCart: Cart, guestCart: Cart): void {
  assertCartNotLocked(sessionCart)
  if (
    (sessionCart.status !== 'active' && sessionCart.status !== 'abandoned') ||
    (guestCart.status !== 'active' && guestCart.status !== 'abandoned')
  ) {
    throw notFound('[internal] cart not found')
  }
}

const mergeLogger = createLogger('cart').child({ component: 'merge' })

/**
 * §12 (rev 10.1 — V9): the absorbed cart of a committed merge releases its code reservations by `cartId`.
 * It never passes through the sweeps. Best effort: an unregistered `promotionCodeService` skips the release,
 * and a failure is logged and reported and never fails the merge (promotions' TTL sweep is the safety net).
 */
async function releaseAbsorbedCartCodes(ctx: CommandRuntimeContext, em: EntityManager, absorbedCart: Cart): Promise<void> {
  try {
    const codeService = tryResolve<CartCodeServiceLike>(ctx.container, 'promotionCodeService')
    if (!codeService) return
    await releaseCartCodeReservations(em, codeService, absorbedCart, 'cart.merge')
  } catch (error) {
    mergeLogger.warn('cart.merge could not release the absorbed cart code reservations', { cartId: absorbedCart.id, err: error })
    reportTelemetryError(error, { module: 'cart', code: 'cart.code_reservation_release_failed' })
  }
}

const mergeCartCommand: CommandHandler<CartMergeInput, CartMergeResult> = {
  id: 'cart.merge',
  // §3.1a's command-undo table: "cart.merge | Yes (cart.mergeUndo, 15 min) | §7.2". The
  // generic undo path below and the standalone `cart.mergeUndo` command share ONE restore
  // function (`restoreCartMerge`) — see this file's header comment.
  isUndoable: true,
  replayAuthorization: { features: ['cart.carts.manage'] },
  async execute(input, ctx) {
    const scope: CartMergeScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const sessionCart = await findOneWithDecryption(
      em,
      Cart,
      { id: input.targetCartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
      {},
      scope,
    )
    if (!sessionCart) throw notFound('[internal] cart not found')

    const guestCart = await findOneWithDecryption(
      em,
      Cart,
      { tokenHash: hashCartToken(input.sourceToken), tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
      {},
      scope,
    )
    // §6a.3's no-write-side-enumeration-oracle discipline extends naturally here: a wrong
    // token, a cross-tenant token and a genuinely absent source cart all collapse to the
    // same 404 — never a distinguishable reason.
    if (!guestCart) throw notFound('[internal] source cart not found')
    const requesterCustomerUserId = await resolveCustomerSessionUserId(ctx.request)
    assertSourceCartOwnedByRequester(guestCart, requesterCustomerUserId)
    if (guestCart.id === sessionCart.id) throw badRequest('[internal] cannot merge a cart into itself')
    assertMergeScope(sessionCart, guestCart, input.routeContext.storeId)
    assertMergeableCartStates(sessionCart, guestCart)

    let now = new Date()
    // §8.3: "rotated on merge and on adoption" — read as: the cart that ends up being the
    // LIVE one after ANY `cart.merge` call gets its token rotated, always, not only in the
    // adoption sub-case. Documented judgment call: rotating unconditionally is the simplest
    // reading that satisfies both named cases in one rule, and a login/merge event is
    // exactly the kind of trust-boundary crossing session-fixation hygiene already rotates
    // tokens for elsewhere in this module (`cart.create`'s own token-per-cart convention).
    const { token: newToken, tokenHash: newTokenHash } = generateCartToken()

    // §8.1 (rev 10.1 — I1): both carts' lines are read, and the outcome, the new lines and
    // the merge log are built, only under both carts' `cart:lines` locks — a line write that
    // committed after the pre-checks above is merged from its committed state, never lost.
    const decideMerge = async () => {
      const sessionLinesAll = (await findWithDecryption(
        em,
        CartLine,
        { cartId: sessionCart.id, deletedAt: null, tenantId: scope.tenantId, organizationId: scope.organizationId },
        {},
        scope,
      )) as CartLine[]
      const guestLinesAll = (await findWithDecryption(
        em,
        CartLine,
        { cartId: guestCart.id, deletedAt: null, tenantId: scope.tenantId, organizationId: scope.organizationId },
        {},
        scope,
      )) as CartLine[]

      const sessionCustomerLines = filterCustomerLines(sessionLinesAll)
      const guestCustomerLines = filterCustomerLines(guestLinesAll)

      let strategy: CartMergeStrategy
      let survivorCart: Cart
      let absorbedCart: Cart
      let absorbedLinesForSnapshot: CartLine[]
      let survivorBuyerContextBefore: SurvivorBuyerContextSnapshot | null = null
      let outcome: StoredMergeOutcomeEntry[] = []
      let newLines: CartLine[] = []

      // §7.1's policy table, rows 1-5 (the sixth, "Proposal accepted -> manual", is §7a's
      // seam and out of scope). Precedence: "guest cart empty" (row 2) is checked FIRST so a
      // cart that is empty on BOTH sides also resolves to `keep_target` (nothing to adopt
      // either) rather than falling through to row 1's condition.
      if (guestCustomerLines.length === 0) {
        // Row 2: keep_target — nothing moves.
        strategy = 'keep_target'
        survivorCart = sessionCart
        absorbedCart = guestCart
        absorbedLinesForSnapshot = guestLinesAll
        outcome = []
      } else if (sessionCustomerLines.length === 0) {
        // Row 1: adopt — the guest cart's ownership is reassigned; it becomes the live cart.
        strategy = 'replace'
        survivorCart = guestCart
        absorbedCart = sessionCart
        absorbedLinesForSnapshot = sessionLinesAll
        survivorBuyerContextBefore = {
          customerId: survivorCart.customerId ?? null,
          customerIds: survivorCart.customerIds ?? null,
          customerUserId: survivorCart.customerUserId ?? null,
          customerGroupIds: survivorCart.customerGroupIds,
          priceKindId: survivorCart.priceKindId ?? null,
          buyerDigest: survivorCart.buyerDigest,
        }
        outcome = []
      } else {
        // Rows 3-5 combined: union (disjoint), sum (matching, default strategy per §7.1),
        // conflict (matching product+variant, differing configuration -> kept separate).
        strategy = 'sum'
        survivorCart = sessionCart
        absorbedCart = guestCart
        absorbedLinesForSnapshot = guestLinesAll

        const maxQuantities = await resolveMaxOrderQuantities(em, ctx.container, scope, survivorCart.storeId ?? null, guestCustomerLines)
        const startingLineNumber = sessionLinesAll.reduce((max, line) => Math.max(max, line.lineNumber), 0) + 1

        // Step 7.4 — §6a.5: the SAME enforcement key §6a.1b/§6a.4 already use elsewhere in
        // this module — enforce iff the SURVIVOR's channel is storefront or a scope was
        // resolved for this call. `routeContext.assortmentScope` is the buyer's own, freshly
        // resolved (`{ fresh: true }`, D-R4-22) scope for THIS request — never the source
        // cart's, and never anything the request body could supply.
        const mergeAssortmentScope = shouldEnforceAssortmentScope(survivorCart.channel, input.routeContext.assortmentScope)
          ? input.routeContext.assortmentScope
          : undefined
        const mergeVisibility: CartVisibilityResult = await evaluateCartVisibility({
          lines: guestCustomerLines.map((line) => ({ productId: line.productId, variantId: line.variantId ?? null })),
          scope: mergeAssortmentScope,
          tenantScope: scope,
          em,
          container: ctx.container,
        })

        const built = buildMergeOutcome(em, guestCustomerLines, sessionCustomerLines, maxQuantities, survivorCart, startingLineNumber, mergeVisibility)
        outcome = built.outcome
        newLines = built.newLines
        // `built.updatedLineIds` (the SUMMED/CAPPED target lines) is not separately emitted —
        // see the "Summed/capped lines are not NEW" comment further down this function.
      }

      const sourceSnapshot: StoredSourceSnapshot = {
        lines: absorbedLinesForSnapshot.map(toCartLineSnapshot),
        ...(survivorBuyerContextBefore ? { survivorBuyerContextBefore } : {}),
      }

      const mergeLog = em.create(CartMergeLog, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        sourceCartId: absorbedCart.id,
        targetCartId: survivorCart.id,
        strategy,
        sourceSnapshot: sourceSnapshot as unknown,
        outcome,
        mergedByActorType: 'buyer' as CartMergeActorType,
        mergedByActorId: input.routeContext.customerUserId ?? null,
        proposalCartId: null,
      })
      return { strategy, survivorCart, absorbedCart, outcome, newLines, mergeLog }
    }

    // Resolved before the locked transaction, so it never needs a second pooled connection;
    // both carts share one currency (checked above).
    const expectedCurrencyCode = sessionCart.currencyCode
    const currencyDecimalPlaces = await resolveCartCurrencyDecimalPlaces(ctx.container, sessionCart)
    const locked: { decision?: Awaited<ReturnType<typeof decideMerge>>; reprice?: CartRepricePlan } = {}
    await withCartLineMutationLock(
      em,
      [sessionCart.id, guestCart.id],
      [
        async () => {
          now = new Date()
          if (!await em.refresh(sessionCart) || !await em.refresh(guestCart)) {
            throw notFound('[internal] cart not found')
          }
          // §8.3: a concurrent merge or adoption that rotated the TARGET's token leaves the
          // target active, so its status alone cannot prove the route's token still holds.
          assertCartTokenHashUnchanged(sessionCart, input.targetTokenHash)
          assertSessionCartOwnedByRequester(sessionCart, requesterCustomerUserId)
          assertMergeableCartStates(sessionCart, guestCart)
          // §8.3: a concurrent merge or adoption of this guest cart rotated its token, so the
          // token this request presented no longer proves possession of the cart.
          if (guestCart.tokenHash !== hashCartToken(input.sourceToken)) {
            throw notFound('[internal] source cart not found')
          }
          // §8.4: a guest source identified to another buyer after the pre-check is refused
          // here, before any activity stamp, adoption or line move.
          assertSourceCartOwnedByRequester(guestCart, requesterCustomerUserId)
          assertCartCurrencyUnchanged(sessionCart, expectedCurrencyCode)
          assertMergeScope(sessionCart, guestCart, input.routeContext.storeId)
          await recordBasketMutationActivity(em, sessionCart, now)
          await recordBasketMutationActivity(em, guestCart, now)
          if (sessionCart.status !== 'active' || guestCart.status !== 'active') {
            throw notFound('[internal] cart not found')
          }
          const decided = await decideMerge()
          const { survivorCart, absorbedCart } = decided
          if (decided.strategy === 'replace') {
            survivorCart.customerId = input.routeContext.customerId
            survivorCart.customerIds = input.routeContext.customerIds
            survivorCart.customerUserId = input.routeContext.customerUserId
            survivorCart.customerGroupIds = input.routeContext.customerGroupIds
            survivorCart.priceKindId = input.routeContext.priceKindId
            survivorCart.buyerDigest = input.routeContext.buyerDigest
          }
          survivorCart.tokenHash = newTokenHash
          absorbedCart.status = 'merged'
          absorbedCart.mergedIntoCartId = survivorCart.id
          absorbedCart.resolvedAt = now
          em.persist(decided.mergeLog)
          for (const line of decided.newLines) em.persist(line)
          locked.decision = decided
        },
        // §7.3: mandatory, whole-cart, for EVERY successful merge outcome (including
        // `keep_target`, where nothing moved) — trigger 2 (buyer identity changes) fires on
        // every login regardless of which §7.1 row the merge resolved to. It runs inside the
        // same transaction and locks as the merge, from the survivor's lines as just written,
        // so a checkout lock can never take the survivor between the merge and its re-price.
        async () => {
          const survivorCart = locked.decision!.survivorCart
          const repriceInput: CartRepriceInput = {
            cartId: survivorCart.id,
            tenantId: survivorCart.tenantId,
            organizationId: survivorCart.organizationId,
            trigger: 'merge',
            routeContext: input.routeContext,
          }
          const lines = await loadCartRepriceLines(em, survivorCart)
          const plan = prepareCartReprice({ em, container: ctx.container, cart: survivorCart, lines, input: repriceInput, now, currencyDecimalPlaces })
          locked.reprice = plan
          await withAtomicFlush(em, plan.phases, { transaction: true, label: 'cart.merge' })
        },
      ],
      'cart.merge',
    )
    if (!locked.decision || !locked.reprice) throw new Error('[internal] cart.merge finished without a merge decision')
    const { strategy, survivorCart, absorbedCart, outcome, newLines, mergeLog } = locked.decision
    await releaseAbsorbedCartCodes(ctx, em, absorbedCart)
    await withdrawAndClearCartApproval(ctx.container, em, absorbedCart, 'cart_merged')

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    // The SURVIVOR cart's own `cart.cart.updated` + indexing fires from the re-price's side
    // effects below — emitting it again here would double-fire for every merge. The ABSORBED
    // cart is never touched by the re-price, so its own side effects fire here, the only
    // place that ever will.
    await emitCrudSideEffects({ dataEngine, action: 'updated', entity: absorbedCart, identifiers: getCartIdentifiers(absorbedCart), events: cartCrudEvents, indexer: cartCrudIndexer })
    for (const line of newLines) {
      await emitCrudSideEffects({ dataEngine, action: 'created', entity: line, identifiers: getCartLineIdentifiers(line), indexer: cartLineCrudIndexer })
      await emitCartEvent('cart.line.added', { id: line.id, cartId: line.cartId, organizationId: line.organizationId, tenantId: line.tenantId })
    }
    // Summed/capped lines are not NEW — the re-price's own whole-cart pass re-prices and
    // `cart.line.updated`-emits every eligible line, this one included, so no separate
    // emission is needed here for `updatedLineIds`.

    // Step 7.4 — §6a.5/D-R4-23: the operator-facing signal, once per request, counting every
    // `'rejected'` entry THIS merge call produced (zero for `keep_target`/`replace`, which
    // never call `buildMergeOutcome` at all).
    const rejectedCount = outcome.filter((entry) => entry.disposition === 'rejected').length
    if (rejectedCount > 0) {
      await emitVisibilityRejectedEvent(survivorCart, rejectedCount, 'merge')
    }

    await emitCartEvent('cart.cart.merged', {
      sourceCartId: absorbedCart.id,
      targetCartId: survivorCart.id,
      tenantId: survivorCart.tenantId,
      organizationId: survivorCart.organizationId,
      kind: 'basket',
      mergeLogId: mergeLog.id,
      strategy,
      proposalCartId: null,
      customerId: survivorCart.customerId ?? null,
      customerUserId: survivorCart.customerUserId ?? null,
    }, { persistent: true, ...organizationEventScope(survivorCart) })
    if (strategy === 'replace') {
      await emitCartEvent('cart.cart.adopted', {
        cartId: survivorCart.id,
        tenantId: survivorCart.tenantId,
        organizationId: survivorCart.organizationId,
        customerId: survivorCart.customerId ?? null,
        customerUserId: survivorCart.customerUserId ?? null,
      }, { persistent: true, ...organizationEventScope(survivorCart) })
    }

    await locked.reprice.emitSideEffects()
    const repriceResult = locked.reprice.buildResult()

    const counts = { merged: 0, summed: 0, capped: 0, declined: 0, rejected: 0 }
    for (const entry of outcome) counts[entry.disposition] += 1
    const publicOutcome: CartMergeOutcomeEntry[] = outcome.map(({ sourceLineId, targetLineId, disposition, reason }) => ({
      sourceLineId,
      targetLineId,
      disposition,
      ...(reason ? { reason } : {}),
    }))

    return {
      cart: repriceResult.cart,
      token: newToken,
      mergeSummary: { strategy, mergeLogId: mergeLog.id, adopted: strategy === 'replace', counts, lines: publicOutcome },
      priceChanges: repriceResult.priceChanges,
      ...(repriceResult.warnings && repriceResult.warnings.length > 0 ? { warnings: repriceResult.warnings } : {}),
    }
  },
  buildLog: async ({ result, input }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('cart.audit.merge', 'Merge cart'),
      resourceKind: 'cart.cart_merge_log',
      resourceId: result.mergeSummary.mergeLogId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      payload: {
        // Lean on purpose: `CartMergeLog` itself (re-read by id below) already carries the
        // full pre-merge snapshot and outcome (§4.4) — duplicating that into the command
        // log's own payload would store the same data twice for no reversibility benefit.
        undo: { mergeLogId: result.mergeSummary.mergeLogId },
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<{ mergeLogId: string }>(logEntry)
    const mergeLogId = payload?.mergeLogId ?? null
    if (!mergeLogId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const mergeLog = await em.findOne(CartMergeLog, { id: mergeLogId })
    if (!mergeLog) return
    if (logEntry?.tenantId && logEntry?.organizationId) {
      ensureSameScope(mergeLog, logEntry.organizationId, logEntry.tenantId)
    }
    // The generic command-undo-log mechanism has no HTTP response to surface a 409 to —
    // mirrors `cart.lines.add`'s own `undo` handler, which silently no-ops rather than
    // throwing when its target data is gone. `cart.mergeUndo` (below) is the path that
    // DOES throw, for the buyer-facing route that can actually show the error.
    if (!isWithinMergeUndoWindow(mergeLog, new Date())) return
    let restored: RestoredMerge
    try {
      restored = await restoreCartMerge(
        em,
        { tenantId: mergeLog.tenantId, organizationId: mergeLog.organizationId },
        mergeLog,
        { container: ctx.container, routeContext: undefined },
      )
    } catch (err) {
      // Same no-HTTP-consumer convention as the window check above: an already-undone
      // log, a window that closed meanwhile or a survivor cart that is locked/no-longer-active
      // is a no-op here, not an error to surface — `cart.mergeUndo` (buyer-facing) is the
      // path that throws these.
      if (
        isCrudHttpError(err) &&
        (err.body?.code === 'merge_already_undone' ||
          err.body?.code === 'merge_undo_window_expired' ||
          err.body?.code === 'cart_not_active' ||
          err.body?.code === 'cart_locked')
      ) {
        return
      }
      throw err
    }
    await emitMergeUndoSideEffects(ctx.container, restored)
  },
}

// ---------------------------------------------------------------------------
// The shared restore function — reached from `cart.merge`'s own generic `undo` above and
// from `cart.mergeUndo` below.
// ---------------------------------------------------------------------------

export const CART_MERGE_UNDO_WINDOW_MINUTES = 15

function isWithinMergeUndoWindow(mergeLog: CartMergeLog, now: Date): boolean {
  const windowMs = CART_MERGE_UNDO_WINDOW_MINUTES * 60_000
  return now.getTime() - mergeLog.createdAt.getTime() <= windowMs
}

type RestoredMerge = {
  survivorCart: Cart
  absorbedCart: Cart
  deletedLineIds: string[]
  restoredLines: CartLine[]
  reprice: CartRepricePlan
}

type RestoreCartMergeOptions = {
  container: CommandRuntimeContext['container']
  routeContext: ResolvedCartRouteContext | undefined
  /** `cart.mergeUndo`: undo whichever merge into the survivor is the most recent once both
   * carts' locks are held, not the one selected before them. */
  selectLatest?: boolean
  /** SHA-256 digest of the token the route resolved the survivor with (§8.3). */
  expectedTokenHash?: string
}

const MERGE_UNDO_SELECTION_ATTEMPTS = 3

async function findLatestMergeLog(em: EntityManager, scope: CartMergeScope, targetCartId: string): Promise<CartMergeLog | null> {
  const logs = (await findWithDecryption(
    em,
    CartMergeLog,
    { targetCartId, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { refresh: true },
    scope,
  )) as CartMergeLog[]
  if (logs.length === 0) return null
  return logs.reduce((a, b) => (a.createdAt.getTime() >= b.createdAt.getTime() ? a : b))
}

/**
 * THE single restore function the PLAN.md row names. Reverses exactly what
 * `mergeCartCommand.execute` did for the given `mergeLog`:
 * - a `'merged'` (union/conflict) outcome entry's target line is soft-deleted (it did not
 *   exist before the merge);
 * - a `'summed'`/`'capped'` entry's target line quantity is restored from the entry's own
 *   `previousTargetQuantity` (§4.4's reversibility extension, see this file's header);
 * - for `strategy: 'replace'` (adoption), the survivor's buyer-identity fields are restored
 *   from `sourceSnapshot.survivorBuyerContextBefore` (see `SurvivorBuyerContextSnapshot`);
 * - the absorbed cart's status is restored to `'active'`, or `'expired'` when its own
 *   `expiresAt` has since passed — mirroring §9's literal "`merged -> active | expired`"
 *   nuance, which the lifecycle table itself scopes to "Proposals only." Documented
 *   judgment call (task brief): read that scoping as under-specified prose rather than an
 *   actual exclusion of the ordinary guest-merge case — §7.2's "`POST /current/undo-merge`
 *   restores the pre-merge state... within 15 minutes" and §3.1a's command-undo table
 *   (listing `cart.merge`/`cart.mergeUndo` as ordinary commands with no proposal caveat)
 *   both describe exactly the case this function implements, with no proposal involved.
 *
 * Does NOT re-rotate the survivor's token: the token the client currently holds (whatever
 * `cart.merge` rotated it to) remains the valid credential for addressing this cart after
 * undo — token rotation is a session-fixation hygiene action, not buyer-visible "state" for
 * undo to reverse (see `mergeCartCommand`'s own rotation comment above). This is also
 * exactly what makes ADOPTION-undo reachable at all: the pre-rotation guest token is never
 * recoverable (only its hash was ever stored, §8.3) — a client undoing an adoption MUST
 * have captured the NEW token from the adoption response and present THAT to resolve
 * "current cart" for the undo call. Narrower than the non-adoption case in exactly that
 * one respect (a client that discarded the new token cannot reach undo at all for an
 * adopted cart), documented here per the task brief rather than silently shipped.
 */
async function restoreCartMerge(
  em: EntityManager,
  scope: CartMergeScope,
  mergeLog: CartMergeLog,
  options: RestoreCartMergeOptions,
): Promise<RestoredMerge> {
  let selected = mergeLog
  for (let attempt = 1; attempt <= MERGE_UNDO_SELECTION_ATTEMPTS; attempt += 1) {
    const attempted = await restoreSelectedCartMerge(em, scope, selected, options)
    if (attempted.restored) return attempted.restored
    // A newer merge into the survivor came from a different cart, so it needs that cart's
    // lock: release these, then take the pair the newer merge names.
    selected = attempted.latest
  }
  throw new CartLineMutationLockTimeoutError()
}

async function restoreSelectedCartMerge(
  em: EntityManager,
  scope: CartMergeScope,
  mergeLog: CartMergeLog,
  options: RestoreCartMergeOptions,
): Promise<{ restored: RestoredMerge; latest?: undefined } | { restored?: undefined; latest: CartMergeLog }> {
  // Review finding: this log could otherwise be restored repeatedly within the 15-minute
  // window — a second call would re-apply `previousTargetQuantity`, wiping any edit made
  // after the first undo. `undoneAt` is set once, at the end of this function's own
  // transaction, and checked here on every call.
  if (mergeLog.undoneAt) {
    throw new CrudHttpError(409, { error: '[internal] merge_already_undone', code: 'merge_already_undone' })
  }

  const survivorCart = await findOneWithDecryption(
    em,
    Cart,
    { id: mergeLog.targetCartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
    {},
    scope,
  )
  if (!survivorCart) throw notFound('[internal] merged cart no longer exists')
  // Review finding: neither cart's state was ever checked — a buyer who merges, locks and
  // converts within the window could still undo-merge, soft-deleting lines from the
  // locked/converted cart and bringing the absorbed cart back `active` with lines that are
  // already in the order. Mirrors `commands/lines.ts`'s `loadMutableCart` convention.
  assertCartNotLocked(survivorCart)
  if (survivorCart.status !== 'active') {
    throw new CrudHttpError(409, { error: '[internal] cart_not_active', code: 'cart_not_active', status: survivorCart.status })
  }
  const absorbedCart = await findOneWithDecryption(
    em,
    Cart,
    { id: mergeLog.sourceCartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
    {},
    scope,
  )
  if (!absorbedCart) throw notFound('[internal] absorbed cart no longer exists')

  // Resolved before the locked transaction, so it never needs a second pooled connection.
  const expectedCurrencyCode = survivorCart.currencyCode
  const currencyDecimalPlaces = await resolveCartCurrencyDecimalPlaces(options.container, survivorCart)
  const deletedLineIds: string[] = []
  const restoredLines: CartLine[] = []
  // Taken again once both locks are held, so the window is judged at the time the undo runs.
  let now = new Date()
  const locked: { log: CartMergeLog; newerLog?: CartMergeLog; reprice?: CartRepricePlan } = { log: mergeLog }

  await withCartLineMutationLock(
    em,
    [survivorCart.id, absorbedCart.id],
    [
      async () => {
        // §8.1 (rev 10.1 — I1): the pre-checks above ran before the locks; a token rotation,
        // a `cart.lock`, a newer merge or a second undo that committed meanwhile is judged
        // here, before anything is restored.
        now = new Date()
        if (!await em.refresh(survivorCart)) throw notFound('[internal] merged cart no longer exists')
        assertCartTokenHashUnchanged(survivorCart, options.expectedTokenHash)
        if (options.routeContext) assertSessionCartOwnedByRequester(survivorCart, options.routeContext.customerUserId ?? null)
        assertCartNotLocked(survivorCart)
        if (survivorCart.status !== 'active') {
          throw new CrudHttpError(409, { error: '[internal] cart_not_active', code: 'cart_not_active', status: survivorCart.status })
        }
        if (options.selectLatest) {
          const latest = await findLatestMergeLog(em, scope, survivorCart.id)
          if (!latest) throw notFound('[internal] no merge to undo for this cart')
          if (latest.sourceCartId !== absorbedCart.id) {
            locked.newerLog = latest
            return
          }
          locked.log = latest
        }
        assertCartCurrencyUnchanged(survivorCart, expectedCurrencyCode)
        const log = locked.log
        await em.refresh(log)
        if (log.undoneAt) {
          throw new CrudHttpError(409, { error: '[internal] merge_already_undone', code: 'merge_already_undone' })
        }
        if (!isWithinMergeUndoWindow(log, now)) {
          throw new CrudHttpError(409, { error: '[internal] merge_undo_window_expired', code: 'merge_undo_window_expired' })
        }
        await em.refresh(absorbedCart)
        if (absorbedCart.status !== 'merged') {
          throw new CrudHttpError(409, { error: '[internal] cart_not_active', code: 'cart_not_active', status: absorbedCart.status })
        }

        // Read under the locks, refreshed: a line update that committed after an earlier read
        // would otherwise leave a stale quantity equal to `previousTargetQuantity`, so the
        // assignment below would produce no change set and the undo would keep the wrong one.
        const outcome = (log.outcome ?? []) as StoredMergeOutcomeEntry[]
        const touchedLineIds = outcome.map((entry) => entry.targetLineId).filter((id): id is string => !!id)
        const targetLines = touchedLineIds.length
          ? ((await findWithDecryption(
              em,
              CartLine,
              { id: { $in: touchedLineIds }, cartId: survivorCart.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
              { refresh: true },
              scope,
            )) as CartLine[])
          : []
        const targetLineById = new Map(targetLines.map((line) => [line.id, line]))
        const snapshot = normalizeSourceSnapshot(log.sourceSnapshot)

        for (const entry of outcome) {
          if (!entry.targetLineId) continue
          const line = targetLineById.get(entry.targetLineId)
          if (!line) continue
          if (entry.disposition === 'merged') {
            line.deletedAt = now
            deletedLineIds.push(line.id)
          } else if ((entry.disposition === 'summed' || entry.disposition === 'capped') && entry.previousTargetQuantity != null) {
            line.quantity = entry.previousTargetQuantity
            restoredLines.push(line)
          }
        }

        if (log.strategy === 'replace' && snapshot.survivorBuyerContextBefore) {
          const before = snapshot.survivorBuyerContextBefore
          survivorCart.customerId = before.customerId
          survivorCart.customerIds = before.customerIds
          survivorCart.customerUserId = before.customerUserId
          survivorCart.customerGroupIds = before.customerGroupIds
          survivorCart.priceKindId = before.priceKindId
          survivorCart.buyerDigest = before.buyerDigest
        }

        const absorbedExpired = absorbedCart.expiresAt.getTime() <= now.getTime()
        absorbedCart.status = absorbedExpired ? 'expired' : 'active'
        absorbedCart.mergedIntoCartId = null
        absorbedCart.resolvedAt = absorbedExpired ? now : null

        log.undoneAt = now
      },
      // The mandatory re-price runs in the same transaction and under the same locks as the
      // restore, so a checkout lock cannot take the survivor between the two.
      async () => {
        if (locked.newerLog) return
        const repriceInput: CartRepriceInput = {
          cartId: survivorCart.id,
          tenantId: survivorCart.tenantId,
          organizationId: survivorCart.organizationId,
          trigger: 'merge',
          routeContext: options.routeContext,
        }
        const lines = await loadCartRepriceLines(em, survivorCart)
        const plan = prepareCartReprice({ em, container: options.container, cart: survivorCart, lines, input: repriceInput, now, currencyDecimalPlaces })
        locked.reprice = plan
        await withAtomicFlush(em, plan.phases, { transaction: true, label: 'cart.mergeUndo' })
      },
    ],
    'cart.mergeUndo',
  )

  if (locked.newerLog) return { latest: locked.newerLog }
  if (!locked.reprice) throw new Error('[internal] cart.mergeUndo finished without a reprice plan')
  return { restored: { survivorCart, absorbedCart, deletedLineIds, restoredLines, reprice: locked.reprice } }
}

async function emitMergeUndoSideEffects(
  container: { resolve: <T = unknown>(name: string) => T },
  restored: RestoredMerge,
): Promise<void> {
  const dataEngine = container.resolve('dataEngine') as DataEngine
  await emitCrudSideEffects({ dataEngine, action: 'updated', entity: restored.absorbedCart, identifiers: getCartIdentifiers(restored.absorbedCart), events: cartCrudEvents, indexer: cartCrudIndexer })
  for (const lineId of restored.deletedLineIds) {
    await emitCartEvent('cart.line.removed', { id: lineId, cartId: restored.survivorCart.id, organizationId: restored.survivorCart.organizationId, tenantId: restored.survivorCart.tenantId })
  }
  for (const line of restored.restoredLines) {
    await emitCrudSideEffects({ dataEngine, action: 'updated', entity: line, identifiers: getCartLineIdentifiers(line), indexer: cartLineCrudIndexer })
    await emitCartEvent('cart.line.updated', { id: line.id, cartId: line.cartId, organizationId: line.organizationId, tenantId: line.tenantId })
  }
  // The survivor cart's own `cart.cart.updated` fires from the re-price's side effects,
  // same "let reprice cover what it always covers anyway" discipline as the merge command.
  await restored.reprice.emitSideEffects()
}

// ---------------------------------------------------------------------------
// cart.mergeUndo — the buyer-facing entry point, `POST /current/undo-merge`.
// ---------------------------------------------------------------------------

export type CartMergeUndoInput = {
  /** The cart addressed by the CURRENT session token — for the ordinary (non-adoption)
   * case this is the same cart the original merge's target was; for an undone ADOPTION
   * this is the adopted cart, reached via the NEW token the merge response returned (see
   * `restoreCartMerge`'s own doc comment for why that is the only way undo can reach it). */
  cartId: string
  tenantId: string
  organizationId: string
  routeContext?: ResolvedCartRouteContext
  /** SHA-256 digest of the `X-Cart-Token` the route resolved `cartId` with — re-checked under
   * the locks, so a token rotated in between gets the no-oracle 404. */
  cartTokenHash?: string
}

export type CartMergeUndoResult = {
  cart: CartRepriceResult['cart']
  priceChanges: CartRepriceResult['priceChanges']
  warnings?: CartRepriceResult['warnings']
}

const mergeUndoCommand: CommandHandler<CartMergeUndoInput, CartMergeUndoResult> = {
  id: 'cart.mergeUndo',
  // Undoing an undo is not a modeled feature — no `undo` handler, matching this module's
  // existing precedent for commands §3.1a's own undo table marks "No" (`cart.reprice`, etc).
  isUndoable: false,
  async execute(input, ctx) {
    const scope: CartMergeScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const cart = await findOneWithDecryption(
      em,
      Cart,
      { id: input.cartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
      {},
      scope,
    )
    if (!cart) throw notFound('[internal] cart not found')

    const latest = await findLatestMergeLog(em, scope, cart.id)
    if (!latest) throw notFound('[internal] no merge to undo for this cart')

    // Unlike the generic `cart.merge.undo` handler (silently no-ops past the window — it
    // has no HTTP response to surface anything to), this public command throws a `409` the
    // route maps straight through: a buyer-initiated action gets a real, visible answer.
    // Carries an explicit `code` (§15a's error-catalogue convention — e.g.
    // `code_reservation_unavailable`) rather than a bare `conflict()` message, so a client
    // can switch on it instead of string-matching `error`. Checked again under the locks,
    // against the merge that is the most recent once they are held.
    if (!isWithinMergeUndoWindow(latest, new Date())) {
      throw new CrudHttpError(409, { error: '[internal] merge_undo_window_expired', code: 'merge_undo_window_expired' })
    }

    const restored = await restoreCartMerge(em, scope, latest, {
      container: ctx.container,
      routeContext: input.routeContext,
      selectLatest: true,
      expectedTokenHash: input.cartTokenHash,
    })
    await emitMergeUndoSideEffects(ctx.container, restored)
    const repriceResult = restored.reprice.buildResult()

    return {
      cart: repriceResult.cart,
      priceChanges: repriceResult.priceChanges,
      ...(repriceResult.warnings && repriceResult.warnings.length > 0 ? { warnings: repriceResult.warnings } : {}),
    }
  },
}

registerCommand(mergeCartCommand)
registerCommand(mergeUndoCommand)

export { mergeCartCommand, mergeUndoCommand }
export type { CartMergeLineDisposition }
