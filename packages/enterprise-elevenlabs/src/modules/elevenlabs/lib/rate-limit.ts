import { createHash } from 'node:crypto'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import {
  checkRateLimit,
  enforceIpRateLimit,
  getClientIp,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_FALLBACK_KEY,
  type RateLimiterContainer,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { UntrustedAdmissionScope } from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
import type { ServiceResolver } from './conversation-service'

/**
 * Ceilings for the public ElevenLabs routes and staff link reissuance.
 *
 * When a trusted reverse proxy provides a client IP (`RATE_LIMIT_TRUST_PROXY_DEPTH > 0`),
 * per-IP ceilings run before credential lookups. Without a trusted client IP (the default
 * `trustProxyDepth=0`), public routes separate unverified failures from verified per-resource
 * buckets via `untrusted-webhook-admission` so anonymous floods cannot 429 valid callers
 * across tenants while bad traffic remains throttled.
 */
export const ELEVENLABS_RATE_LIMITS = {
  postCallPerIp: { points: 300, duration: 60, keyPrefix: 'elevenlabs:post-call:ip' },
  postCallGlobal: { points: 1200, duration: 60, keyPrefix: 'elevenlabs:post-call:global' },
  postCallUnverified: { points: 300, duration: 60, keyPrefix: 'elevenlabs:post-call:unverified' },
  postCallAdmission: { points: 10, duration: 10, keyPrefix: 'elevenlabs:post-call:admission' },
  postCallVerified: { points: 300, duration: 60, keyPrefix: 'elevenlabs:post-call:verified' },
  toolPerIp: { points: 600, duration: 60, keyPrefix: 'elevenlabs:tool:ip' },
  toolPerRouteKey: { points: 240, duration: 60, keyPrefix: 'elevenlabs:tool:route' },
  toolUnverified: { points: 600, duration: 60, keyPrefix: 'elevenlabs:tool:unverified' },
  toolAdmission: { points: 10, duration: 10, keyPrefix: 'elevenlabs:tool:admission' },
  inviteePerIp: { points: 60, duration: 60, keyPrefix: 'elevenlabs:invitee:ip' },
  inviteeUnverified: { points: 60, duration: 60, keyPrefix: 'elevenlabs:invitee:unverified' },
  inviteeAdmission: { points: 10, duration: 10, keyPrefix: 'elevenlabs:invitee:admission' },
  inviteeVerified: { points: 60, duration: 60, keyPrefix: 'elevenlabs:invitee:verified' },
  conversationLinkPerUser: { points: 60, duration: 60, keyPrefix: 'elevenlabs:conversation-link:user' },
} satisfies Record<string, RateLimitConfig>

export const ELEVENLABS_POST_CALL_ADMISSION_SCOPE: UntrustedAdmissionScope = {
  namespace: 'elevenlabs',
  scopeKey: 'post-call',
  unverifiedConfig: ELEVENLABS_RATE_LIMITS.postCallUnverified,
  admissionConfig: ELEVENLABS_RATE_LIMITS.postCallAdmission,
  telemetryModule: 'elevenlabs',
  telemetryCode: 'elevenlabs.post_call_rate_limit_failed',
}

export const ELEVENLABS_TOOL_ADMISSION_SCOPE: UntrustedAdmissionScope = {
  namespace: 'elevenlabs',
  scopeKey: 'tool',
  unverifiedConfig: ELEVENLABS_RATE_LIMITS.toolUnverified,
  admissionConfig: ELEVENLABS_RATE_LIMITS.toolAdmission,
  telemetryModule: 'elevenlabs',
  telemetryCode: 'elevenlabs.tool_rate_limit_failed',
}

export const ELEVENLABS_INVITEE_ADMISSION_SCOPE: UntrustedAdmissionScope = {
  namespace: 'elevenlabs',
  scopeKey: 'invitee',
  unverifiedConfig: ELEVENLABS_RATE_LIMITS.inviteeUnverified,
  admissionConfig: ELEVENLABS_RATE_LIMITS.inviteeAdmission,
  telemetryModule: 'elevenlabs',
  telemetryCode: 'elevenlabs.invitee_rate_limit_failed',
}

export type ElevenLabsRateLimitCheck =
  | { config: RateLimitConfig; key: 'ip' }
  | { config: RateLimitConfig; key: 'global' }
  | { config: RateLimitConfig; key: { value: string } }

function resolveLimiter(container: ServiceResolver): RateLimiterService | null {
  return tryResolve<RateLimiterService>(container as unknown as SoftResolver, 'rateLimiterService') ?? null
}

export function buildElevenLabsScopedBucketKey(parts: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')
}

export function hasTrustedElevenLabsClientIp(container: ServiceResolver, req: Request): boolean {
  const limiter = resolveLimiter(container)
  if (!limiter) return false
  return getClientIp(req, limiter.trustProxyDepth) !== null
}

export async function enforceElevenLabsTrustedIpRateLimit(
  container: ServiceResolver,
  req: Request,
  config: RateLimitConfig,
  errorMessage: string = RATE_LIMIT_ERROR_FALLBACK,
  telemetryCode: string = 'elevenlabs.rate_limit_failed',
): Promise<Response | null> {
  return enforceIpRateLimit(req, config, {
    container: container as unknown as RateLimiterContainer,
    key: (clientIp) => clientIp,
    errorMessage,
    telemetryModule: 'elevenlabs',
    telemetryCode,
  })
}

export async function enforceElevenLabsVerifiedRateLimit(
  container: ServiceResolver,
  req: Request,
  config: RateLimitConfig,
  bucketKey: string,
  errorMessage: string = RATE_LIMIT_ERROR_FALLBACK,
  telemetryCode: string = 'elevenlabs.rate_limit_failed',
): Promise<Response | null> {
  return enforceIpRateLimit(req, config, {
    container: container as unknown as RateLimiterContainer,
    key: (clientIp) => (clientIp ? null : bucketKey),
    errorMessage,
    telemetryModule: 'elevenlabs',
    telemetryCode,
  })
}

export async function enforceElevenLabsExplicitRateLimit(
  container: ServiceResolver,
  req: Request,
  config: RateLimitConfig,
  bucketKey: string,
  errorMessage: string = RATE_LIMIT_ERROR_FALLBACK,
  telemetryCode: string = 'elevenlabs.rate_limit_failed',
): Promise<Response | null> {
  return enforceIpRateLimit(req, config, {
    container: container as unknown as RateLimiterContainer,
    key: bucketKey,
    errorMessage,
    telemetryModule: 'elevenlabs',
    telemetryCode,
  })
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
    try {
      const limited = await checkRateLimit(limiter, check.config, key, errorMessage)
      if (limited) return limited
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, {
        module: 'elevenlabs',
        code: 'elevenlabs.rate_limit_failed',
      })
      return null
    }
  }
  return null
}
