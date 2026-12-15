import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'

/**
 * The customer user id of the request's own customer session — the `customer_auth_token`
 * cookie or a Bearer customer JWT, with its live session check (§8.4, D-R5-21). Never the
 * cached buyer context and never a request body field.
 *
 * Returns `null` when there is no request, no session, a session that does not validate (an
 * expired, revoked or staff-audience token, or a validation error), or when `customer_accounts`
 * is disabled. For an identified basket every `null` is the uniform `404`.
 */
export async function resolveCustomerSessionUserId(request: Request | null | undefined): Promise<string | null> {
  if (!request) return null
  if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) return null
  const { getCustomerAuthFromRequest } = await import('@open-mercato/core/modules/customer_accounts/lib/customerAuth')
  const auth = await getCustomerAuthFromRequest(request)
  return auth?.sub ?? null
}

export function assertCartBuyerIdentity(
  cartCustomerUserId: string | null | undefined,
  requesterCustomerUserId: string | null | undefined,
): void {
  if (cartCustomerUserId && cartCustomerUserId !== (requesterCustomerUserId ?? null)) {
    throw notFound('[internal] cart not found')
  }
}
