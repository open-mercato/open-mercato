import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
/**
 * Server-side customer auth helpers for Next.js server components.
 *
 * Uses the `cookies()` API from `next/headers` to read the customer auth token
 * from cookies — analogous to `getAuthFromCookies()` for staff auth.
 */

import { cookies, headers } from 'next/headers'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { verifyAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import {
  CUSTOMER_AUTH_COOKIE_NAME,
  readUniqueSessionCookieFromStore,
  readUniqueSessionCookieFromHeader,
} from '@open-mercato/shared/lib/auth/cookies'
import { CUSTOMER_JWT_AUDIENCE, CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { DomainMappingService } from '@open-mercato/core/modules/customer_accounts/services/domainMappingService'
import { tryNormalizeHostname } from '@open-mercato/core/modules/customer_accounts/lib/hostname'
import { platformDomains } from '@open-mercato/core/modules/customer_accounts/lib/platformDomains'
import { CustomerAuthUnavailableError, validateUserState, type CustomerAuthResolution } from './customerAuth'
import type { CustomerAuthContext } from './customerAuth'
import { isCustomerPortalAccessError } from './portalAccess'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('customer_accounts').child({ component: 'customer-auth-server' })

export type { CustomerAuthContext }

async function findSessionStillActive(input: {
  sessionId: string
  userId: string
  tenantId: string
  organizationId: string
}) {
  const container = await createRequestContainer()
  const service = container.resolve('customerSessionService') as InstanceType<typeof CustomerSessionService>
  return service.findActiveSessionForClaims(input)
}

/**
 * Read and verify customer auth from cookies in server components.
 *
 * Returns the customer auth context if a valid customer JWT is found,
 * or null if not authenticated.
 *
 * @example
 * ```tsx
 * // In a server component or catch-all route
 * import { getCustomerAuthFromCookies } from '@open-mercato/core/modules/customer_accounts/lib/customerAuthServer'
 *
 * const customerAuth = await getCustomerAuthFromCookies()
 * if (!customerAuth) redirect('/login')
 * ```
 */
async function readCustomerAuthFromCookies(
  options?: { expectedTenantId?: string },
): Promise<CustomerAuthContext | null> {
  const rawCookieHeader = (await headers()).get('cookie')
  if (readUniqueSessionCookieFromHeader(rawCookieHeader, CUSTOMER_AUTH_COOKIE_NAME).status === 'duplicate') {
    return null
  }
  const cookieStore = await cookies()
  const tokenCookie = readUniqueSessionCookieFromStore(cookieStore, CUSTOMER_AUTH_COOKIE_NAME)
  if (tokenCookie.status !== 'present') return null
  const token = tokenCookie.value

  try {
    const payload = verifyAudienceJwt(CUSTOMER_JWT_AUDIENCE, token) as Record<string, unknown> | null
    if (!payload) return null
    if (payload.type !== 'customer') return null
    const sid = typeof payload.sid === 'string' ? payload.sid : ''
    if (!sid) return null
    const tenantId = String(payload.tenantId)
    const userId = String(payload.sub)
    const organizationId = String(payload.orgId)
    if (options?.expectedTenantId && options.expectedTenantId !== tenantId) {
      // Cross-host JWT replay defense. See spec rev 5 Customer Authentication
      // section: the host-resolved tenant is the authoritative scope; mismatched
      // JWTs are rejected as if unauthenticated.
      return null
    }
    return await runWithDatabaseExecutionContext(
      { kind: 'identity', tenantId, source: 'identity', operation: 'customer-cookie-authentication' },
      async () => {
        try {
          const session = await findSessionStillActive({
            sessionId: sid,
            userId,
            tenantId,
            organizationId,
          })
          if (!session) return null

          const userState = await validateUserState(
            userId,
            tenantId,
            organizationId,
            payload.iat,
            session.createdAt,
          )
          if (!userState.valid || !userState.tenantId || !userState.organizationId) return null

          return {
            sub: userId,
            sid,
            type: 'customer',
            // Authorization scope comes from userState (re-derived from the DB in validateUserState),
            // not from the JWT's own tenantId/orgId/customerEntityId/personEntityId claims (#2244).
            tenantId: userState.tenantId,
            orgId: userState.organizationId,
            email: String(payload.email || ''),
            displayName: String(payload.displayName || ''),
            customerEntityId: userState.customerEntityId ?? null,
            personEntityId: userState.personEntityId ?? null,
            resolvedFeatures: userState.resolvedFeatures,
            isPortalAdmin: userState.isPortalAdmin,
          }
        } catch (error) {
          if (isCustomerPortalAccessError(error) && error.status === 403) return null
          throw new CustomerAuthUnavailableError(error)
        }
      },
    )
  } catch (error) {
    if (error instanceof CustomerAuthUnavailableError) throw error
    // Invalid or expired JWT — treat as unauthenticated
    return null
  }
}

export async function resolveCustomerAuthFromCookiesDetailed(
  options?: { expectedTenantId?: string },
): Promise<CustomerAuthResolution> {
  try {
    const auth = await readCustomerAuthFromCookies(options)
    return { auth, status: auth ? 'authenticated' : 'unauthenticated' }
  } catch {
    return { auth: null, status: 'error' }
  }
}

export async function getCustomerAuthFromCookies(
  options?: { expectedTenantId?: string },
): Promise<CustomerAuthContext | null> {
  return (await resolveCustomerAuthFromCookiesDetailed(options)).auth
}

/**
 * Convenience wrapper for custom-domain pages: resolves the host, calls
 * getCustomerAuthFromCookies with the host-resolved tenant as expectedTenantId.
 *
 * Use from server components rendered under custom domains.
 */
export async function getCustomerAuthForHost(
  host: string | null | undefined,
): Promise<CustomerAuthContext | null> {
  if (!host) return getCustomerAuthFromCookies()

  try {
    const hostname = tryNormalizeHostname(host)
    if (!hostname) return getCustomerAuthFromCookies()
    if (platformDomains().includes(hostname)) return getCustomerAuthFromCookies()

    const container = await createRequestContainer()
    const service = container.resolve('domainMappingService') as InstanceType<typeof DomainMappingService>
    const resolved = await service.resolveByHostname(hostname)
    if (!resolved || resolved.status !== 'active') return null
    return getCustomerAuthFromCookies({ expectedTenantId: resolved.tenantId })
  } catch (err) {
    logger.warn('Domain resolve failed; falling back to platform cookie', { err })
    return getCustomerAuthFromCookies()
  }
}
