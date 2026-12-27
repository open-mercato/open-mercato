import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import {
  checkRateLimit,
  getClientIp,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_FALLBACK_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import type { ServiceResolver } from './conversation-service'

/**
 * Ceilings for the public ElevenLabs routes. ElevenLabs delivers webhooks and server-tool calls from a
 * small set of shared egress IPs (every tenant's traffic), so the per-IP limits for those routes are
 * generous; the per-route-key and global ceilings bound what one leaked key or one flood can cost.
 */
export const ELEVENLABS_RATE_LIMITS = {
  postCallPerIp: { points: 300, duration: 60, keyPrefix: 'elevenlabs:post-call:ip' },
  postCallGlobal: { points: 1200, duration: 60, keyPrefix: 'elevenlabs:post-call:global' },
  toolPerIp: { points: 600, duration: 60, keyPrefix: 'elevenlabs:tool:ip' },
  toolPerRouteKey: { points: 240, duration: 60, keyPrefix: 'elevenlabs:tool:route' },
  inviteePerIp: { points: 60, duration: 60, keyPrefix: 'elevenlabs:invitee:ip' },
} satisfies Record<string, RateLimitConfig>

export type ElevenLabsRateLimitCheck =
  | { config: RateLimitConfig; key: 'ip' }
  | { config: RateLimitConfig; key: 'global' }
  | { config: RateLimitConfig; key: { value: string } }

function resolveLimiter(container: ServiceResolver): RateLimiterService | null {
  return tryResolve<RateLimiterService>(container as unknown as SoftResolver, 'rateLimiterService') ?? null
}

/**
 * Applies the checks in order and returns the first 429 response, or null. Runs before any credential
 * lookup or body read. Without a registered limiter (a supported deployment shape) it fails open, as
 * does a limiter whose store is unreachable: these routes carry live calls and provider deliveries, and
 * every one of them still verifies its credential. A request without a trusted client IP shares the
 * fallback bucket.
 */
export async function enforceElevenLabsRateLimits(
  container: ServiceResolver,
  req: Request,
  checks: readonly ElevenLabsRateLimitCheck[],
  errorMessage: string = RATE_LIMIT_ERROR_FALLBACK,
): Promise<Response | null> {
  const limiter = resolveLimiter(container)
  if (!limiter) return null
  const clientIp = getClientIp(req, limiter.trustProxyDepth) ?? RATE_LIMIT_FALLBACK_KEY
  for (const check of checks) {
    const key = check.key === 'ip' ? clientIp : check.key === 'global' ? 'all' : check.key.value
    const limited = await checkRateLimit(limiter, check.config, key, errorMessage)
    if (limited) return limited
  }
  return null
}
