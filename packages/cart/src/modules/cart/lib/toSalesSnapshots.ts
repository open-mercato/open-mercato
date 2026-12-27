import type { EntityManager } from '@mikro-orm/postgresql'
import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { SalesAdjustmentDraft, SalesLineSnapshot } from '@open-mercato/core/modules/sales/lib/types'
import type {
  BuyerContext,
  CartDiscountEffect,
  CodeRef,
  EvaluateItem,
} from '@open-mercato/promotions/modules/promotions/lib/types'
import { Cart, CartLine, CartPromotionApplication } from '../data/entities'
import { isLockHeldBy } from '../commands/lock'
import { buildOrderDiscountDraft, toPromotionCartLine } from './promotionContext'
import { toCartTotalsLineSnapshot } from './reprice'

/**
 * §3.1a / §9.1 "Snapshot read" (C7, D-R5-CA6, D-R5-CA18): the one source checkout uses to build
 * the order or quote. Lines come from the same `toCartTotalsLineSnapshot` mapping that produced
 * `Cart.totals`; adjustments come from the same order-discount draft builder the totals phase
 * used, applied to the effect each order-scope application row stored (D-CA3-3).
 */
export type CartSalesSnapshotLine = { cartLineId: string; snapshot: SalesLineSnapshot }

export type CartSalesSnapshotAppliedCode = { codeId: string; codeString: string; promotionId: string }

export type CartSalesSnapshot = {
  lines: CartSalesSnapshotLine[]
  adjustments: SalesAdjustmentDraft[]
  appliedCodes: CartSalesSnapshotAppliedCode[]
  totals: Record<string, unknown>
  currencyCode: string
  updatedAt: Date
}

export type GetCartSalesSnapshotInput = {
  cartId: string
  tenantId: string
  organizationId: string
  checkoutSessionId: string
  checkoutAttempt?: number
}

function hasAmounts(application: CartPromotionApplication): boolean {
  return application.amountNet != null && application.amountGross != null
}

function isCartDiscountEffect(effect: Record<string, unknown> | null | undefined): effect is Record<string, unknown> & CartDiscountEffect {
  return effect?.type === 'CART_DISCOUNT'
}

/**
 * rev 10.7: a row qualifies when it carries both amounts, or when it is an `ADD_FREE_ITEM`
 * effect with both amounts null that names a live promotion-origin line of this cart.
 */
function qualifiesAsAppliedCode(application: CartPromotionApplication, giftLineIds: Set<string>): boolean {
  if (hasAmounts(application)) return true
  if (application.amountNet != null || application.amountGross != null) return false
  if (application.effect?.type !== 'ADD_FREE_ITEM') return false
  return application.cartLineId != null && giftLineIds.has(application.cartLineId)
}

function collectAppliedCodes(
  applications: CartPromotionApplication[],
  giftLineIds: Set<string>,
): CartSalesSnapshotAppliedCode[] {
  const seen = new Map<string, CartSalesSnapshotAppliedCode>()
  for (const application of applications) {
    if (!application.codeId || seen.has(application.codeId)) continue
    if (!qualifiesAsAppliedCode(application, giftLineIds)) continue
    seen.set(application.codeId, {
      codeId: application.codeId,
      codeString: application.code ?? '',
      promotionId: application.promotionId,
    })
  }
  return Array.from(seen.values())
}

function buildAdjustments(cart: Cart, applications: CartPromotionApplication[]): SalesAdjustmentDraft[] {
  return applications
    .filter((application) => application.scope === 'order' && hasAmounts(application))
    .flatMap((application) => {
      const effect = application.effect
      if (!isCartDiscountEffect(effect)) return []
      return [buildOrderDiscountDraft(application.promotionId, effect, cart.locale)]
    })
}

/** Pure over an already-loaded cart, its live lines and its application rows. */
export function buildCartSalesSnapshot(
  cart: Cart,
  lines: CartLine[],
  applications: CartPromotionApplication[],
): CartSalesSnapshot {
  const liveLines = lines.filter((line) => line.flagState == null)
  const giftLineIds = new Set(liveLines.filter((line) => line.origin === 'promotion').map((line) => line.id))
  return {
    lines: liveLines.map((line) => ({
      cartLineId: line.id,
      snapshot: toCartTotalsLineSnapshot(line, cart.currencyCode, cart.taxMode),
    })),
    adjustments: buildAdjustments(cart, applications),
    appliedCodes: collectAppliedCodes(applications, giftLineIds),
    totals: { ...(cart.totals ?? {}) },
    currencyCode: cart.currencyCode,
    updatedAt: cart.updatedAt,
  }
}

/**
 * §9.1: answers only for a locked cart with a live lock held by the given
 * `(checkoutSessionId, checkoutAttempt)` pair. Anything else is the uniform `404`.
 */
export async function getCartSalesSnapshot(em: EntityManager, input: GetCartSalesSnapshotInput): Promise<CartSalesSnapshot> {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  if (!input.checkoutSessionId) throw notFound('[internal] cart not found')
  const cart = await findOneWithDecryption(
    em,
    Cart,
    { id: input.cartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
    {},
    scope,
  )
  const holder = { checkoutSessionId: input.checkoutSessionId, checkoutAttempt: input.checkoutAttempt ?? null }
  const liveLock = cart?.lockExpiresAt != null && cart.lockExpiresAt.getTime() > Date.now()
  if (!cart || !isLockHeldBy(cart, holder) || !liveLock) throw notFound('[internal] cart not found')

  const lines = (await findWithDecryption(
    em,
    CartLine,
    { cartId: cart.id, deletedAt: null, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { orderBy: { lineNumber: 'ASC' } },
    scope,
  )) as CartLine[]
  const applications = (await findWithDecryption(
    em,
    CartPromotionApplication,
    { cartId: cart.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
    {},
    scope,
  )) as CartPromotionApplication[]
  return buildCartSalesSnapshot(cart, lines, applications)
}

export type GetCartCheckoutPricingInputArgs = {
  cartId: string
  tenantId: string
  organizationId: string
}

/** What `cart.reprice` sends to `promotionsService.evaluate` for this cart, minus the reservation housekeeping. */
export type CartCheckoutPromotionContext = {
  items: EvaluateItem[]
  buyer: BuyerContext
  codes: CodeRef[]
}

export type CartCheckoutPricingInput = CartSalesSnapshot & { promotion: CartCheckoutPromotionContext }

/**
 * Every code entered on the cart: one entry per distinct `code_id`, whatever effect its promotion
 * retained. Unlike `appliedCodes`, a code whose promotion has no cart-stage effect stays in.
 */
export function collectEnteredCodes(applications: CartPromotionApplication[]): CodeRef[] {
  const codes = new Map<string, CodeRef>()
  for (const application of applications) {
    if (!application.codeId || codes.has(application.codeId)) continue
    codes.set(application.codeId, {
      id: application.codeId,
      type: application.codeType === 'dynamic' ? 'dynamic' : 'static',
    })
  }
  return Array.from(codes.values())
}

/** Pure over an already-loaded cart, its live lines and its application rows. */
export function buildCartCheckoutPricingInput(
  cart: Cart,
  lines: CartLine[],
  applications: CartPromotionApplication[],
): CartCheckoutPricingInput {
  const evaluableLines = lines.filter((line) => line.flagState == null && line.origin !== 'promotion')
  return {
    ...buildCartSalesSnapshot(cart, lines, applications),
    promotion: {
      items: evaluableLines.map(toPromotionCartLine),
      buyer: {
        customerId: cart.customerId ?? null,
        customerIds: [...(cart.customerIds ?? [])],
        customerGroupIds: [...(cart.customerGroupIds ?? [])],
      },
      codes: collectEnteredCodes(applications),
    },
  }
}

/**
 * §3.1a (rev 10.20): the pricing input of a scoped basket for checkout's delivery evaluation and
 * `quoted_totals`. No lock, no write, no reservation extension; `null` for an unknown,
 * out-of-scope or proposal cart.
 */
export async function getCartCheckoutPricingInput(
  em: EntityManager,
  input: GetCartCheckoutPricingInputArgs,
): Promise<CartCheckoutPricingInput | null> {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const cart = await findOneWithDecryption(
    em,
    Cart,
    { id: input.cartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
    {},
    scope,
  )
  if (!cart) return null
  const lines = (await findWithDecryption(
    em,
    CartLine,
    { cartId: cart.id, deletedAt: null, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { orderBy: { lineNumber: 'ASC' } },
    scope,
  )) as CartLine[]
  const applications = (await findWithDecryption(
    em,
    CartPromotionApplication,
    { cartId: cart.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
    {},
    scope,
  )) as CartPromotionApplication[]
  return buildCartCheckoutPricingInput(cart, lines, applications)
}
