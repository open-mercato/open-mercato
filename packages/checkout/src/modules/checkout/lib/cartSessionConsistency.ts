import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { checkoutSessionsUnavailableError } from './cartCheckoutView'

export const CART_STORE_MISMATCH_CODE = 'cart_store_mismatch'
export const SALES_CHANNEL_UNRESOLVED_CODE = 'sales_channel_unresolved'

/** The part of the `ecommerce` store context checkout reads (SPEC-029), declared locally (D-R5-18). */
export type CheckoutStoreContext = {
  store: { id: string; settings?: unknown }
  channel: { salesChannelId: string } | null
  tenantId?: string
  organizationId?: string
}

type StoreContextResolver = {
  resolve?: (request: Request, opts?: { fresh?: boolean }) => Promise<CheckoutStoreContext>
}

export type CartConsistencyCartSnapshot = {
  storeId: string | null
  channel: string
  currencyCode: string
  tenantId: string
  organizationId: string
}

export type CartConsistencySessionSnapshot = {
  channel: string
  currencyCode: string
  tenantId: string
  organizationId: string
}

export type CartChannelSnapshot = {
  storeId: string | null
  channel: string
  salesChannelId: string | null
}

function cartStoreMismatchError(reason: 'tenant_organization' | 'channel' | 'currency' | 'store'): CrudHttpError {
  return new CrudHttpError(409, {
    error: '[internal] the cart does not match the checkout session store, channel, currency, tenant or organization',
    code: CART_STORE_MISMATCH_CODE,
    reason,
  })
}

/**
 * C9 (§7.1 check 4), the one guard session creation and submit share: tenant, organization,
 * channel and currency must equal the session's, and a cart with a store must belong to the store
 * resolved for the request. A store-less cart (link, API) is never compared on store (X13).
 */
export function assertCartMatchesCheckoutScope(input: {
  cart: CartConsistencyCartSnapshot
  session: CartConsistencySessionSnapshot
  resolvedStoreId: string | null
}): void {
  const { cart, session, resolvedStoreId } = input
  if (cart.tenantId !== session.tenantId || cart.organizationId !== session.organizationId) {
    throw cartStoreMismatchError('tenant_organization')
  }
  if (cart.channel !== session.channel) throw cartStoreMismatchError('channel')
  if (cart.currencyCode !== session.currencyCode) throw cartStoreMismatchError('currency')
  if (cart.storeId != null && cart.storeId !== resolvedStoreId) throw cartStoreMismatchError('store')
}

function storeResolutionStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : null
}

/**
 * Resolves the request's store context once, fresh (D-R4-22), when either check needs it: the
 * store comparison of a cart with a store, or the default sales channel of a storefront cart that
 * carries none. A storefront cart without `storeContextService` (or without a request) answers
 * `503 checkout_sessions_unavailable` (§3.4), as does a store context that fails server-side. A
 * host the service refuses (4xx) resolves to no store.
 */
export async function resolveCheckoutStoreContext(
  container: SoftResolver,
  cart: CartChannelSnapshot,
  request: Request | null | undefined,
): Promise<CheckoutStoreContext | null> {
  const needsStore = cart.storeId != null
  const needsChannel = cart.salesChannelId == null && cart.channel === 'storefront'
  if (!needsStore && !needsChannel) return null
  const storeContextService = tryResolve<StoreContextResolver>(container, 'storeContextService')
  if (!storeContextService || typeof storeContextService.resolve !== 'function' || !request) {
    throw checkoutSessionsUnavailableError('a storefront cart needs a resolvable store context')
  }
  try {
    return await storeContextService.resolve(request, { fresh: true })
  } catch (error) {
    const status = storeResolutionStatus(error)
    if (status === null) throw error
    if (status >= 500) throw checkoutSessionsUnavailableError('the store context could not be resolved')
    return null
  }
}

export type RequestStoreContext = CheckoutStoreContext & { tenantId: string; organizationId: string }

/**
 * The store context the request's host resolves to, or null when no storefront answers for it
 * (no `ecommerce`, an API host, a refused host, a context without tenant or organization). A store
 * context that fails server-side answers `503 checkout_sessions_unavailable`.
 */
export async function resolveRequestStoreContext(
  container: SoftResolver,
  request: Request,
): Promise<RequestStoreContext | null> {
  const storeContextService = tryResolve<StoreContextResolver>(container, 'storeContextService')
  if (!storeContextService || typeof storeContextService.resolve !== 'function') return null
  try {
    const context = await storeContextService.resolve(request)
    if (!context?.tenantId || !context.organizationId) return null
    return { ...context, tenantId: context.tenantId, organizationId: context.organizationId }
  } catch (error) {
    const status = storeResolutionStatus(error)
    if (status === null) throw error
    if (status >= 500) throw checkoutSessionsUnavailableError('the store context could not be resolved')
    return null
  }
}

/** The tenant and organization of the store the request's host resolves to (see `resolveRequestStoreContext`). */
export async function resolveRequestStoreScope(
  container: SoftResolver,
  request: Request,
): Promise<{ tenantId: string; organizationId: string } | null> {
  const context = await resolveRequestStoreContext(container, request)
  return context ? { tenantId: context.tenantId, organizationId: context.organizationId } : null
}

/**
 * §7.1 check 5 (D-R5-CH9): the cart's own sales channel, else for a storefront cart the store's
 * default channel binding. The pay-link fallback (the link's `sales_channel_id`) joins with link
 * sessions.
 */
export function resolveCheckoutSalesChannelId(
  cart: Pick<CartChannelSnapshot, 'channel' | 'salesChannelId'>,
  storeContext: CheckoutStoreContext | null,
): string | null {
  if (cart.salesChannelId) return cart.salesChannelId
  if (cart.channel === 'storefront') return storeContext?.channel?.salesChannelId ?? null
  return null
}

/**
 * R10/C21: a cart token presented on a store of another tenant or organization answers the same
 * `404` as an unknown token, so the storefront never confirms that the token exists elsewhere.
 */
function assertStoreContextOwnsCart(
  storeContext: CheckoutStoreContext | null,
  cart: Pick<CartConsistencyCartSnapshot, 'tenantId' | 'organizationId'>,
): void {
  if (!storeContext?.tenantId) return
  if (storeContext.tenantId === cart.tenantId && storeContext.organizationId === cart.organizationId) return
  throw new CrudHttpError(404, { error: '[internal] cart not found' })
}

/**
 * Runs §7.1 checks 4 and 5 against one fresh store-context resolution and returns the resolved
 * sales channel.
 */
export async function assertCartReadyForCheckout(input: {
  container: SoftResolver
  cart: CartConsistencyCartSnapshot & CartChannelSnapshot
  session: CartConsistencySessionSnapshot
  request: Request | null | undefined
}): Promise<{ salesChannelId: string }> {
  const storeContext = await resolveCheckoutStoreContext(input.container, input.cart, input.request)
  assertStoreContextOwnsCart(storeContext, input.cart)
  assertCartMatchesCheckoutScope({
    cart: input.cart,
    session: input.session,
    resolvedStoreId: storeContext?.store.id ?? null,
  })
  const salesChannelId = resolveCheckoutSalesChannelId(input.cart, storeContext)
  if (!salesChannelId) {
    throw new CrudHttpError(422, {
      error: '[internal] no sales channel resolves for this cart',
      code: SALES_CHANNEL_UNRESOLVED_CODE,
    })
  }
  return { salesChannelId }
}
