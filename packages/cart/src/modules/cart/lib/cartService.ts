import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Cart, CartLine } from '../data/entities'
import type { CartStatus } from '../data/entities'
import { toCartSummary } from '../commands/cart'
import type { CartSummary } from '../commands/cart'
import { toCartLineSnapshot } from '../commands/lines'
import type { CartLineSnapshot } from '../commands/lines'
import { freshLockNeedsRouteContext, lockCartCommand, markConvertedCommand, unlockCartCommand } from '../commands/lock'
import { recordSessionBindingCaller } from './sessionBinding'
import type {
  CartLockInput,
  CartLockResult,
  CartMarkConvertedInput,
  CartMarkConvertedResult,
  CartUnlockInput,
  CartUnlockResult,
} from '../commands/lock'
import { isCartStoreContextUnavailableError, resolveCartRouteContext } from './routeContext'
import type { ResolvedCartRouteContext } from './routeContext'
import { isStorefrontResolutionError } from './storefrontResolutionError'
import { getCartCheckoutView, resolveCheckoutCartRefByToken } from './checkoutView'
import { hashCartToken } from './token'
import type { CartServiceCheckoutCartRef, CartServiceCheckoutView, CartServiceCheckoutViewInput } from './checkoutView'

import { getCartCheckoutPricingInput, getCartSalesSnapshot } from './toSalesSnapshots'
import type {
  CartCheckoutPricingInput,
  CartCheckoutPromotionContext,
  CartSalesSnapshot,
  GetCartCheckoutPricingInputArgs,
  GetCartSalesSnapshotInput,
} from './toSalesSnapshots'

export type { CartServiceCheckoutCartRef, CartServiceCheckoutView, CartServiceCheckoutViewInput }
export type { CartSalesSnapshot, GetCartSalesSnapshotInput }
export type { CartCheckoutPricingInput, CartCheckoutPromotionContext, GetCartCheckoutPricingInputArgs }

// Step 7.5 — §9/§3.1a's own prose repeatedly says `cartService.lock`/`.unlock`/
// `.markConverted` ("checkout calls the DI service/command directly, in-process") — but
// this module has never built an actual `cartService` class before this step; every other
// "service-shaped" capability here is a plain command dispatched via
// `commandBus.execute(...)`. Mirrors `promotions/lib/promotions-service.ts`'s
// `PromotionsServiceImpl` (Step 2.6) at this module's own much smaller scale: a thin class
// wrapping `container.resolve('commandBus').execute(...)` per method, so the spec's own
// named call shape is real and callable for whenever `checkout` lands. The commands in
// `commands/lock.ts` remain the actual source of truth — this facade adds no logic of its
// own beyond resolving the command bus and building a minimal `CommandRuntimeContext`.

export type CartServiceContainer = {
  resolve: <T = unknown>(name: string) => T
}

/**
 * §9.1: `request` is checkout's buyer request. For a `storefront` cart without a `routeContext`,
 * `lock` resolves one from it (`{ fresh: true }`); for any other channel it is ignored.
 */
export type CartServiceLockInput = CartLockInput & { request?: Request | null }

export type CartServiceGetForOrganizationsInput = {
  tenantId: string
  organizationIds: string[] | null
  cartId: string
}

export type CartServiceResolveBasketByTokenInput = {
  token: string
  tenantId: string
  organizationId: string
  storeId: string | null
}

export type CartServiceResolvedBasketIdentity = {
  id: string
  tenantId: string
  organizationId: string
  storeId: string | null
  status: CartStatus
  customerId: string | null
  customerUserId: string | null
}

export type CartServiceGetProposalCartLinesInput = {
  tenantId: string
  organizationId: string
  proposalCartId: string
}

export type CartServiceProposalCartLine = {
  productId: string
  variantId: string | null
  quantity: string
  configuration: Record<string, unknown> | null
}

export type CartServiceGetProposalCartPricedLinesInput = {
  tenantId: string
  organizationId: string
  proposalCartId: string
}

export type CartServiceProposalCartPricedLine = Pick<
  CartLineSnapshot,
  | 'id'
  | 'productId'
  | 'variantId'
  | 'sku'
  | 'name'
  | 'quantity'
  | 'unitPriceNet'
  | 'unitPriceGross'
  | 'taxRate'
  | 'priceKindId'
  | 'priceRowId'
  | 'lineTotals'
>

export type CartServiceProposalCartPricedDetail = {
  currencyCode: string
  status: CartStatus
  expiresAt: Date
  lines: CartServiceProposalCartPricedLine[]
} | null

export type CartService = {
  /** §9.1: a fresh lock, or (same holder, live lock, or `extendOnly`) an extend of it; `extended` tells which. */
  lock(input: CartServiceLockInput): Promise<CartLockResult>
  /**
   * §9.1: releases the lock held by `input.checkoutSessionId`. Pass it on every call; omitting it
   * is deprecated (Release 4 behaviour plus the `cart.session_binding.missing` warning) and
   * becomes the uniform `404` in a later minor release (earliest-removal=0.13.0).
   */
  unlock(input: CartUnlockInput): Promise<CartUnlockResult>
  /**
   * §9.1: converts the live lock held by `input.checkoutSessionId`; `salesOrderId` /
   * `salesQuoteId` must match the lock purpose. Omitting the session id is deprecated as on
   * `unlock` (earliest-removal=0.13.0).
   */
  markConverted(input: CartMarkConvertedInput): Promise<CartMarkConvertedResult>
  /**
   * §3.1a (rev 10.2 — D-R5-CA14): the live cart for checkout's session create, `/current` reads
   * and submit precondition 3; `null` for an unknown, out-of-scope or proposal cart. Optional so
   * a Release 4 replacement still compiles; checkout answers `503` without it.
   */
  getCheckoutView?(input: CartServiceCheckoutViewInput): Promise<CartServiceCheckoutView | null>
  /**
   * §3.1a (rev 10.13 — D-CA3-2): the basket a cart token names, with its scope, for checkout's
   * rate-limited `POST /api/checkout/sessions`; `null` without telling unknown and proposal apart.
   */
  resolveCheckoutCartByToken?(input: { token: string }): Promise<CartServiceCheckoutCartRef | null>
  /**
   * §3.1a / §9.1 "Snapshot read" (C7): the lines, order-scope adjustments and applied codes behind
   * `Cart.totals`, for the live lock of `(checkoutSessionId, checkoutAttempt)` only; anything else
   * is the uniform `404`.
   */
  getSalesSnapshot?(input: GetCartSalesSnapshotInput): Promise<CartSalesSnapshot>
  /**
   * §3.1a (rev 10.20): `getSalesSnapshot`'s lines, adjustments, applied codes, totals, currency and
   * `updatedAt` for a scoped basket, plus the promotion context `cart.reprice` evaluates (non-flagged,
   * non-gift items, the buyer, every entered code). No lock, no write; `null` for an unknown,
   * out-of-scope or proposal cart. Optional so a replacement still compiles; checkout then shows no
   * delivery discount and stores no `quoted_totals`.
   */
  getCheckoutPricingInput?(input: GetCartCheckoutPricingInputArgs): Promise<CartCheckoutPricingInput | null>
  /**
   * §3.1a (rev 10.1): a `kind = 'basket'` cart of the tenant within `organizationIds` (`null` =
   * every organization of the tenant, `[]` = none), or `null`.
   */
  getForOrganizations?(input: CartServiceGetForOrganizationsInput): Promise<CartSummary | null>
  /**
   * §3.1a / §8.3: the identity of the basket a token names within the given tenant, organization
   * and store; `null` for an unknown token, a proposal cart, another scope or a scope that
   * contradicts the caller's authenticated principal (a staff session of another tenant or
   * organization included). The caller applies the §8.4 binding.
   */
  resolveBasketByToken?(input: CartServiceResolveBasketByTokenInput): Promise<CartServiceResolvedBasketIdentity | null>
  /**
   * §3.1a (rev 10.1): the live lines of a `kind = 'proposal'` cart in line order, in
   * `cart.proposal.create`'s line-input shape; `[]` for an unknown, out-of-scope or basket id.
   */
  getProposalCartLines?(input: CartServiceGetProposalCartLinesInput): Promise<CartServiceProposalCartLine[]>
  /**
   * §3.1a (rev 10.1): a `kind = 'proposal'` cart's live lines with their stored pricing columns,
   * never re-priced; `null` once the proposal cart is gone or for a basket id.
   */
  getProposalCartPricedLines?(input: CartServiceGetProposalCartPricedLinesInput): Promise<CartServiceProposalCartPricedDetail>
}

type CartServiceAuthContext = CommandRuntimeContext['auth']

// Same "resolve `auth` off whatever is registered on the container, tolerate it being
// absent" convention `promotions-service.ts`'s `resolvePromotionsServiceScope` documents at
// length — unlike that facade, none of `cart.lock`/`.unlock`/`.markConverted` read
// `ctx.auth` themselves (every scope field they need arrives explicitly on the command
// input, since `checkout`, the only intended caller, already has its own resolved
// tenant/organization by the time it reaches this facade), so a missing `auth` token is not
// a failure here — it only affects the command bus's own interceptor/audit attribution.
function resolveCartServiceAuth(container: CartServiceContainer): CartServiceAuthContext {
  try {
    return (container.resolve<CartServiceAuthContext>('auth') ?? null) as CartServiceAuthContext
  } catch {
    return null
  }
}

function buildCartServiceCommandContext(
  container: CartServiceContainer,
  input: { tenantId: string; organizationId: string },
): CommandRuntimeContext {
  return {
    container: container as unknown as CommandRuntimeContext['container'],
    auth: resolveCartServiceAuth(container),
    organizationScope: null,
    selectedOrganizationId: input.organizationId,
    organizationIds: [input.organizationId],
  }
}

function resolveCartServiceCommandBus(container: CartServiceContainer): CommandBus {
  return container.resolve<CommandBus>('commandBus')
}

const uuidSchema = z.string().uuid()

function isUuid(value: unknown): value is string {
  return uuidSchema.safeParse(value).success
}

type ProposalCartScope = { tenantId: string; organizationId: string; proposalCartId: string }

function isProposalCartScope(input: ProposalCartScope): boolean {
  return isUuid(input.tenantId) && isUuid(input.organizationId) && isUuid(input.proposalCartId)
}

async function findProposalCart(em: EntityManager, input: ProposalCartScope): Promise<Cart | null> {
  if (!isProposalCartScope(input)) return null
  return findOneWithDecryption(
    em,
    Cart,
    { id: input.proposalCartId, tenantId: input.tenantId, organizationId: input.organizationId, kind: 'proposal' as const },
    {},
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
}

async function findProposalCartLines(em: EntityManager, input: ProposalCartScope): Promise<CartLine[]> {
  return findWithDecryption(
    em,
    CartLine,
    { cartId: input.proposalCartId, tenantId: input.tenantId, organizationId: input.organizationId, deletedAt: null },
    { orderBy: { lineNumber: 'ASC' } },
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
}

export class CartServiceImpl implements CartService {
  constructor(private readonly container: CartServiceContainer) {}

  async lock(input: CartServiceLockInput): Promise<CartLockResult> {
    const { request, ...commandInput } = input
    const routeContext = commandInput.routeContext ?? (request ? await this.resolveLockRouteContext(commandInput, request) : undefined)
    const commandBus = resolveCartServiceCommandBus(this.container)
    const ctx = buildCartServiceCommandContext(this.container, commandInput)
    const { result } = await commandBus.execute<CartLockInput, CartLockResult>(lockCartCommand.id, {
      input: { ...commandInput, routeContext },
      ctx,
    })
    return result
  }

  async getCheckoutView(input: CartServiceCheckoutViewInput): Promise<CartServiceCheckoutView | null> {
    return getCartCheckoutView(this.container.resolve<EntityManager>('em').fork(), input)
  }

  async resolveCheckoutCartByToken(input: { token: string }): Promise<CartServiceCheckoutCartRef | null> {
    return resolveCheckoutCartRefByToken(this.container.resolve<EntityManager>('em').fork(), input.token)
  }

  async getSalesSnapshot(input: GetCartSalesSnapshotInput): Promise<CartSalesSnapshot> {
    return getCartSalesSnapshot(this.container.resolve<EntityManager>('em').fork(), input)
  }

  async getCheckoutPricingInput(input: GetCartCheckoutPricingInputArgs): Promise<CartCheckoutPricingInput | null> {
    if (!isUuid(input.cartId) || !isUuid(input.tenantId) || !isUuid(input.organizationId)) return null
    return getCartCheckoutPricingInput(this.container.resolve<EntityManager>('em').fork(), input)
  }

  async getForOrganizations(input: CartServiceGetForOrganizationsInput): Promise<CartSummary | null> {
    if (!isUuid(input.tenantId) || !isUuid(input.cartId)) return null
    const organizationIds = Array.isArray(input.organizationIds) ? input.organizationIds.filter(isUuid) : null
    if (Array.isArray(organizationIds) && organizationIds.length === 0) return null
    const em = this.container.resolve<EntityManager>('em').fork()
    const where = {
      id: input.cartId,
      tenantId: input.tenantId,
      kind: 'basket' as const,
      ...(Array.isArray(organizationIds) ? { organizationId: { $in: organizationIds } } : {}),
    }
    const cart = await findOneWithDecryption(em, Cart, where, {}, { tenantId: input.tenantId })
    return cart ? toCartSummary(cart) : null
  }

  async resolveBasketByToken(input: CartServiceResolveBasketByTokenInput): Promise<CartServiceResolvedBasketIdentity | null> {
    if (!isUuid(input.tenantId) || !isUuid(input.organizationId)) return null
    if (input.storeId != null && !isUuid(input.storeId)) return null
    const auth = resolveCartServiceAuth(this.container)
    if (auth?.tenantId && auth.tenantId !== input.tenantId) return null
    if (auth?.orgId && auth.orgId !== input.organizationId) return null
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = this.container.resolve<EntityManager>('em').fork()
    const cart = await findOneWithDecryption(
      em,
      Cart,
      {
        tokenHash: hashCartToken(input.token),
        kind: 'basket' as const,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        storeId: input.storeId ?? null,
      },
      {},
      scope,
    )
    if (!cart) return null
    return {
      id: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      storeId: cart.storeId ?? null,
      status: cart.status,
      customerId: cart.customerId ?? null,
      customerUserId: cart.customerUserId ?? null,
    }
  }

  async getProposalCartLines(input: CartServiceGetProposalCartLinesInput): Promise<CartServiceProposalCartLine[]> {
    const em = this.container.resolve<EntityManager>('em').fork()
    const proposal = await findProposalCart(em, input)
    if (!proposal) return []
    const lines = await findProposalCartLines(em, input)
    return lines.map((line) => ({
      productId: line.productId,
      variantId: line.variantId ?? null,
      quantity: line.quantity,
      configuration: line.configuration ?? null,
    }))
  }

  async getProposalCartPricedLines(
    input: CartServiceGetProposalCartPricedLinesInput,
  ): Promise<CartServiceProposalCartPricedDetail> {
    const em = this.container.resolve<EntityManager>('em').fork()
    const proposal = await findProposalCart(em, input)
    if (!proposal) return null
    const lines = await findProposalCartLines(em, input)
    return {
      currencyCode: proposal.currencyCode,
      status: proposal.status,
      expiresAt: proposal.expiresAt,
      lines: lines.map((line) => {
        const snapshot = toCartLineSnapshot(line)
        return {
          id: snapshot.id,
          productId: snapshot.productId,
          variantId: snapshot.variantId,
          sku: snapshot.sku,
          name: snapshot.name,
          quantity: snapshot.quantity,
          unitPriceNet: snapshot.unitPriceNet,
          unitPriceGross: snapshot.unitPriceGross,
          taxRate: snapshot.taxRate,
          priceKindId: snapshot.priceKindId,
          priceRowId: snapshot.priceRowId,
          lineTotals: snapshot.lineTotals,
        }
      }),
    }
  }

  /**
   * §9.1 "Route context" (C2, I7): reads the cart first and resolves a context only for a fresh
   * lock of a `storefront` cart that reaches the context check (never for `extendOnly`, this
   * holder's live lock or a refused cart). Without `ecommerce` the context stays unset (the command then answers
   * `400` for a storefront cart); a `StorefrontResolutionError` keeps its own status and code;
   * any other error propagates.
   */
  private async resolveLockRouteContext(input: CartLockInput, request: Request): Promise<ResolvedCartRouteContext | undefined> {
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = this.container.resolve<EntityManager>('em').fork()
    const cart = await findOneWithDecryption(
      em,
      Cart,
      { id: input.cartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
      {},
      scope,
    )
    if (!cart || !freshLockNeedsRouteContext(cart, input, new Date())) return undefined
    try {
      return await resolveCartRouteContext(request, this.container, { fresh: true })
    } catch (error) {
      if (isCartStoreContextUnavailableError(error)) return undefined
      if (isStorefrontResolutionError(error)) {
        throw new CrudHttpError(error.status, { error: `[internal] ${error.code}`, code: error.code })
      }
      throw error
    }
  }

  async unlock(input: CartUnlockInput): Promise<CartUnlockResult> {
    const commandBus = resolveCartServiceCommandBus(this.container)
    const ctx = buildCartServiceCommandContext(this.container, input)
    if (input.checkoutSessionId === undefined) recordSessionBindingCaller(ctx, new Error().stack)
    const { result } = await commandBus.execute<CartUnlockInput, CartUnlockResult>(unlockCartCommand.id, { input, ctx })
    return result
  }

  async markConverted(input: CartMarkConvertedInput): Promise<CartMarkConvertedResult> {
    const commandBus = resolveCartServiceCommandBus(this.container)
    const ctx = buildCartServiceCommandContext(this.container, input)
    if (input.checkoutSessionId === undefined) recordSessionBindingCaller(ctx, new Error().stack)
    const { result } = await commandBus.execute<CartMarkConvertedInput, CartMarkConvertedResult>(
      markConvertedCommand.id,
      { input, ctx },
    )
    return result
  }
}
