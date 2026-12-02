import { readEndpointRateLimitConfig, readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  checkRateLimit,
  getClientIp,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_FALLBACK_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { SsoAdminScope } from '../services/ssoConfigService'

export type SsoDomainMutationAction = 'mutate' | 'challenge' | 'verify' | 'release'

export interface RateLimitContainer {
  resolve: <T = unknown>(name: string) => T
  hasRegistration?: (name: string) => boolean
}

function resolveRateLimiter(container: RateLimitContainer): RateLimiterService | null {
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration('rateLimiterService')) {
      return null
    }
    const resolved = container.resolve<RateLimiterService>('rateLimiterService')
    return resolved && typeof resolved.consume === 'function' ? resolved : null
  } catch {
    return null
  }
}

export async function checkSsoDomainRateLimit(
  container: RateLimitContainer,
  req: Request,
  scope: SsoAdminScope,
  configId: string,
  action: SsoDomainMutationAction,
): Promise<Response | null> {
  if (!readRateLimitConfig().enabled) return null
  const limiter = resolveRateLimiter(container)
  if (!limiter) return null

  const actorConfig = readEndpointRateLimitConfig(
    action === 'verify' ? 'SSO_DOMAIN_VERIFY_ACTOR' : 'SSO_DOMAIN_MUTATION_ACTOR',
    action === 'verify'
      ? { points: 10, duration: 60, keyPrefix: 'sso-domain-verify-actor' }
      : { points: 20, duration: 60, keyPrefix: 'sso-domain-mutate-actor' },
  )
  const tenantConfig = readEndpointRateLimitConfig(
    action === 'verify' ? 'SSO_DOMAIN_VERIFY_TENANT' : 'SSO_DOMAIN_MUTATION_TENANT',
    action === 'verify'
      ? { points: 30, duration: 60, keyPrefix: 'sso-domain-verify-tenant' }
      : { points: 60, duration: 60, keyPrefix: 'sso-domain-mutate-tenant' },
  )

  const actorKey = scope.actorUserId || getClientIp(req, limiter.trustProxyDepth) || RATE_LIMIT_FALLBACK_KEY
  const actorBlocked = await checkRateLimit(limiter, actorConfig, `${action}:${actorKey}`, RATE_LIMIT_ERROR_FALLBACK)
  if (actorBlocked) return actorBlocked

  const tenantKey = scope.tenantId || scope.organizationId || configId
  return checkRateLimit(limiter, tenantConfig, `${action}:${tenantKey}`, RATE_LIMIT_ERROR_FALLBACK)
}
