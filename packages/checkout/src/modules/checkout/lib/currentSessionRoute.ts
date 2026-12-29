import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CheckoutSession } from '../data/entities'
import { assertCartCheckoutViewAvailable, canBuyerAccessCart, readCartCheckoutView, type CartCheckoutView } from './cartCheckoutView'
import { resolveRequestStoreContext, type RequestStoreContext } from './cartSessionConsistency'
import { hashCheckoutSessionToken } from './sessionToken'

/** §9.0, C4: the only transport of the session token; never a path segment or a query parameter. */
export const CHECKOUT_SESSION_TOKEN_HEADER = 'X-Checkout-Session-Token'

const MAX_SESSION_TOKEN_LENGTH = 512

export function readCheckoutSessionToken(request: Request): string | null {
  const value = request.headers.get(CHECKOUT_SESSION_TOKEN_HEADER)?.trim()
  if (!value || value.length > MAX_SESSION_TOKEN_LENGTH) return null
  return value
}

/** The uniform `404` of §9.0 and §9.2: unknown token, binding mismatch, a cart gone, another tenant. */
export function checkoutSessionNotFoundError(): CrudHttpError {
  return new CrudHttpError(404, { error: '[internal] checkout session not found', code: 'not_found' })
}

export type CheckoutSessionScope = { tenantId: string; organizationId: string }

export type ResolvedCurrentSession = {
  session: CheckoutSession
  scope: CheckoutSessionScope
  view: CartCheckoutView
  /** The store context the request's host resolved to (null for a host no store answers for); read once per request. */
  storeContext: RequestStoreContext | null
}

/**
 * Resolves the session a `X-Checkout-Session-Token` names. The scope-free peek by `token_hash`
 * reads no encrypted column; a storefront host of another tenant or organization and the live
 * cart's buyer binding (D-R5-33, §9.0) are checked before the session itself is decrypted. Every refusal is the same `404` (R10, C21).
 */
export async function resolveCurrentSession(
  container: SoftResolver,
  request: Request,
  token: string,
): Promise<ResolvedCurrentSession> {
  assertCartCheckoutViewAvailable(container)
  const tokenHash = hashCheckoutSessionToken(token)
  const em = (container.resolve('em') as EntityManager).fork()
  const peek = await em.findOne(
    CheckoutSession,
    { tokenHash, deletedAt: null },
    { fields: ['id', 'tenantId', 'organizationId', 'cartId'] },
  )
  if (!peek) throw checkoutSessionNotFoundError()

  const scope: CheckoutSessionScope = { tenantId: peek.tenantId, organizationId: peek.organizationId }
  const storeContext = await resolveRequestStoreContext(container, request)
  if (storeContext && (storeContext.tenantId !== scope.tenantId || storeContext.organizationId !== scope.organizationId)) {
    throw checkoutSessionNotFoundError()
  }
  const view = await readCartCheckoutView(container, { cartId: peek.cartId, ...scope })
  if (!view) throw checkoutSessionNotFoundError()
  if (!(await canBuyerAccessCart(view, scope, request))) throw checkoutSessionNotFoundError()

  const session = await findOneWithDecryption(
    em.fork(),
    CheckoutSession,
    { id: peek.id, ...scope, deletedAt: null },
    undefined,
    scope,
  )
  if (!session) throw checkoutSessionNotFoundError()
  return { session, scope, view, storeContext }
}
