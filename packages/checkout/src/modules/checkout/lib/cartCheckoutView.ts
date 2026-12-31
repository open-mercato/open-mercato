import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'

export const CHECKOUT_SESSIONS_UNAVAILABLE_CODE = 'checkout_sessions_unavailable'

export type CartCheckoutViewStatus = 'active' | 'locked' | 'converted' | 'abandoned' | 'expired' | 'merged'

/**
 * The live cart as `cartService.getCheckoutView` returns it (cart spec §3.1a, checkout §3.3).
 * Checkout reads other modules only through their services and imports nothing from `cart`
 * (D-R5-CH5, D-R5-18), so the shape is declared here.
 */
export type CartCheckoutView = {
  status: CartCheckoutViewStatus
  checkoutSessionId: string | null
  checkoutAttempt: number | null
  lockExpiresAt: Date | string | null
  channel: string
  storeId: string | null
  salesChannelId: string | null
  currencyCode: string
  locale: string
  customerId: string | null
  customerUserId: string | null
  companyId: string | null
  approvalId: string | null
  updatedAt: Date | string
  totals: Record<string, string>
}

export type CartCheckoutViewInput = {
  cartId: string
  tenantId: string
  organizationId: string
}

type CartCheckoutViewService = {
  getCheckoutView?: (input: CartCheckoutViewInput) => Promise<CartCheckoutView | null>
}

export function checkoutSessionsUnavailableError(reason: string): CrudHttpError {
  return new CrudHttpError(503, {
    error: `[internal] checkout sessions are unavailable: ${reason}`,
    code: CHECKOUT_SESSIONS_UNAVAILABLE_CODE,
  })
}

type SalesDocumentCreationKeyReader = {
  findDocumentByCreationKey?: (...args: never[]) => unknown
}

/**
 * §3.4: without `cartService`, or with a `cartService` that does not offer `getCheckoutView` yet,
 * every session operation answers `503 checkout_sessions_unavailable`. The same holds without
 * `sales`: no `salesDocumentLookupService`, or one without `findDocumentByCreationKey`, means no
 * document can be created for a session.
 */
export function assertCartCheckoutViewAvailable(container: SoftResolver): void {
  resolveCartCheckoutViewService(container)
  const lookup = tryResolve<SalesDocumentCreationKeyReader>(container, 'salesDocumentLookupService')
  if (!lookup) throw checkoutSessionsUnavailableError('the sales module is not available')
  if (typeof lookup.findDocumentByCreationKey !== 'function') {
    throw checkoutSessionsUnavailableError('salesDocumentLookupService does not provide findDocumentByCreationKey')
  }
}

function resolveCartCheckoutViewService(container: SoftResolver): Required<CartCheckoutViewService> {
  const cartService = tryResolve<CartCheckoutViewService>(container, 'cartService')
  if (!cartService) throw checkoutSessionsUnavailableError('the cart module is not available')
  if (typeof cartService.getCheckoutView !== 'function') {
    throw checkoutSessionsUnavailableError('cartService does not provide getCheckoutView')
  }
  return cartService as Required<CartCheckoutViewService>
}

/** A `null` result is an unknown or out-of-scope cart; the caller answers `404`. */
export async function readCartCheckoutView(
  container: SoftResolver,
  input: CartCheckoutViewInput,
): Promise<CartCheckoutView | null> {
  const cartService = resolveCartCheckoutViewService(container)
  return (await cartService.getCheckoutView(input)) ?? null
}

/** The storefront cart token header `POST /sessions` resolves to a cart (§9.0). */
export const CHECKOUT_CART_TOKEN_HEADER = 'X-Cart-Token'

export type CheckoutCartRef = {
  cartId: string
  tenantId: string
  organizationId: string
}

type CartCheckoutTokenService = {
  resolveCheckoutCartByToken?: (input: { token: string }) => Promise<CheckoutCartRef | null>
}

/**
 * The cart a cart token names, with its scope, through `cartService.resolveCheckoutCartByToken`.
 * Without `cartService`, or without that method, every session operation answers
 * `503 checkout_sessions_unavailable` (§3.4); `null` is an unknown token.
 */
export async function readCheckoutCartRef(container: SoftResolver, token: string): Promise<CheckoutCartRef | null> {
  const cartService = tryResolve<CartCheckoutTokenService>(container, 'cartService')
  if (!cartService) throw checkoutSessionsUnavailableError('the cart module is not available')
  if (typeof cartService.resolveCheckoutCartByToken !== 'function') {
    throw checkoutSessionsUnavailableError('cartService does not provide resolveCheckoutCartByToken')
  }
  return (await cartService.resolveCheckoutCartByToken({ token })) ?? null
}

export type CheckoutBuyerAuth = {
  sub: string
  tenantId: string
  orgId: string
}

export async function readCustomerAuth(request: Request | null | undefined): Promise<CheckoutBuyerAuth | null> {
  if (!request) return null
  if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) return null
  const { getCustomerAuthFromRequest } = await import('@open-mercato/core/modules/customer_accounts/lib/customerAuth')
  return getCustomerAuthFromRequest(request)
}

/**
 * D-R5-21, C21: an identified cart (live `customerUserId`) is reachable only with that buyer's own
 * customer session in the cart's tenant and organization. Guest carts need no session.
 */
export async function canBuyerAccessCart(
  view: Pick<CartCheckoutView, 'customerUserId'>,
  scope: { tenantId: string; organizationId: string },
  request: Request | null | undefined,
): Promise<boolean> {
  if (!view.customerUserId) return true
  const auth = await readCustomerAuth(request)
  if (!auth) return false
  return auth.sub === view.customerUserId && auth.tenantId === scope.tenantId && auth.orgId === scope.organizationId
}
