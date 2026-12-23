import type { AppContainer } from '../di/container'
import { readRateLimitEnabled } from '../ratelimit/config'
import {
  checkRateLimit,
  rateLimitUnavailableResponse,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from '../ratelimit/helpers'
import type { RateLimiterService } from '../ratelimit/service'
import { reportTelemetryError } from '../telemetry/runtime'

type PasswordPrincipal = {
  sub: string
  tenantId: string | null
  actorTenantId?: unknown
}

export function currentPasswordRateLimit(
  container: Pick<AppContainer, 'resolve'>,
  kind: 'staff' | 'customer',
  principal: PasswordPrincipal,
  translate: (key: string, fallback: string) => string,
) {
  const { actorTenantId, tenantId } = principal
  const homeTenantId = kind === 'staff' && (typeof actorTenantId === 'string' || actorTenantId === null)
    ? actorTenantId
    : tenantId
  const key = `${homeTenantId ?? 'global'}:${principal.sub}`
  const config = { points: 5, duration: 60, blockDuration: 60, keyPrefix: `${kind}-current-password` }
  let limiter: RateLimiterService | null = null

  return {
    async check() {
      if (!readRateLimitEnabled()) return null
      const unavailableMessage = translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)
      try {
        limiter = container.resolve<RateLimiterService | undefined>('rateLimiterService', { allowUnregistered: true }) ?? null
        if (limiter) {
          return await checkRateLimit(limiter, config, key, translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK), {
            failClosed: true,
            unavailableMessage,
          })
        }
      } catch {
        reportTelemetryError(new Error('[internal] Current password rate limit unavailable'), {
          module: 'shared',
          code: 'shared.current_password_rate_limit_unavailable',
        })
      }
      return rateLimitUnavailableResponse(unavailableMessage)
    },
    async reset() {
      try {
        await limiter?.delete(key, config)
      } catch {
        reportTelemetryError(new Error('[internal] Current password rate limit reset failed'), {
          module: 'shared',
          code: 'shared.current_password_rate_limit_reset_failed',
        })
      }
    },
  }
}
