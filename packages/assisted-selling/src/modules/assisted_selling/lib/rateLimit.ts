import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  checkRateLimit,
  getClientIp,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

type AssistedSellingBuyerRateLimitDefaults = { envPrefix: string; points: number; keyPrefix: string }

/** Spec §6.2: per-minute limits of the four buyer routes, each applied per IP and per token. */
export const ASSISTED_SELLING_BUYER_RATE_LIMITS = {
  read: { envPrefix: 'ASSISTED_SELLING_THREAD_READ', points: 120, keyPrefix: 'assisted_selling_thread_read' },
  open: { envPrefix: 'ASSISTED_SELLING_THREAD_OPEN', points: 10, keyPrefix: 'assisted_selling_thread_open' },
  message: { envPrefix: 'ASSISTED_SELLING_THREAD_MESSAGE', points: 30, keyPrefix: 'assisted_selling_thread_message' },
  events: { envPrefix: 'ASSISTED_SELLING_THREAD_EVENTS', points: 240, keyPrefix: 'assisted_selling_thread_events' },
} as const satisfies Record<string, AssistedSellingBuyerRateLimitDefaults>

export type AssistedSellingBuyerRateLimitEndpoint = keyof typeof ASSISTED_SELLING_BUYER_RATE_LIMITS

export const ASSISTED_SELLING_RATE_LIMITER_UNAVAILABLE_CODE = 'rate_limiter_unavailable'

const ASSISTED_SELLING_RATE_LIMIT_WINDOW_SECONDS = 60

export const ASSISTED_SELLING_CLIENT_IP_UNAVAILABLE_MESSAGE =
  'Assisted-selling buyer rate limits cannot read the client IP (check RATE_LIMIT_TRUST_PROXY_DEPTH against your proxy chain); only the per-cart-token buckets apply.'

const logger = createLogger('assisted_selling').child({ component: 'rate-limit' })

let unusableClientIpFlagged = false

function flagUnusableClientIp(trustProxyDepth: number): void {
  if (unusableClientIpFlagged) return
  unusableClientIpFlagged = true
  if (process.env.NODE_ENV === 'production') {
    logger.error(ASSISTED_SELLING_CLIENT_IP_UNAVAILABLE_MESSAGE, { trustProxyDepth })
    getTelemetryRuntime()?.reportError(new Error(`[internal] ${ASSISTED_SELLING_CLIENT_IP_UNAVAILABLE_MESSAGE}`), {
      module: 'assisted_selling',
      code: 'assisted_selling.rate_limit_client_ip_unavailable',
    })
    return
  }
  logger.warn(ASSISTED_SELLING_CLIENT_IP_UNAVAILABLE_MESSAGE, { trustProxyDepth })
}

export function readAssistedSellingBuyerRateLimitConfig(endpoint: AssistedSellingBuyerRateLimitEndpoint): RateLimitConfig {
  const defaults = ASSISTED_SELLING_BUYER_RATE_LIMITS[endpoint]
  return readEndpointRateLimitConfig(defaults.envPrefix, {
    points: defaults.points,
    duration: ASSISTED_SELLING_RATE_LIMIT_WINDOW_SECONDS,
    keyPrefix: defaults.keyPrefix,
  })
}

/** The per-token bucket key: a domain-separated digest, never the raw token. */
export function buildAssistedSellingTokenRateLimitKey(token: string): string {
  return `token:${createHash('sha256').update(`assisted_selling:rate-limit:${token}`).digest('hex')}`
}

function resolveRateLimiter(container: AppContainer): RateLimiterService | null {
  if (typeof container.hasRegistration === 'function' && !container.hasRegistration('rateLimiterService')) return null
  try {
    return container.resolve<RateLimiterService | null>('rateLimiterService') ?? null
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'assisted_selling', code: 'assisted_selling.rate_limiter_resolution_failed' })
    return null
  }
}

async function translateOrFallback(key: string, fallback: string): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate(key, fallback)
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'assisted_selling', code: 'assisted_selling.rate_limit_translation_failed' })
    return fallback
  }
}

async function unavailableResponse(): Promise<NextResponse> {
  return NextResponse.json(
    {
      error: await translateOrFallback(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK),
      code: ASSISTED_SELLING_RATE_LIMITER_UNAVAILABLE_CODE,
    },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  )
}

/**
 * Spec §6.2 (rev 6.3, I8, D-R5-AS3): every buyer route runs this first. A request must pass the
 * per-IP bucket (when the client IP can be read) and the per-token bucket (when a token is
 * present). All four routes fail closed: no limiter, a degraded limiter or a throwing check
 * answer `503 rate_limiter_unavailable`. An unreadable client IP keeps the per-token bucket and
 * is flagged once per process.
 */
export async function enforceAssistedSellingBuyerRateLimit(
  container: AppContainer,
  req: Request,
  endpoint: AssistedSellingBuyerRateLimitEndpoint,
  token: string | null,
): Promise<NextResponse | null> {
  const limiter = resolveRateLimiter(container)
  if (!limiter) {
    logger.error('Assisted-selling buyer rate limiter is not registered; check the RATE_LIMIT_* configuration', { endpoint })
    return unavailableResponse()
  }
  try {
    const config = readAssistedSellingBuyerRateLimitConfig(endpoint)
    const clientIp = getClientIp(req, limiter.trustProxyDepth)
    if (!clientIp) flagUnusableClientIp(limiter.trustProxyDepth)
    const keys: string[] = []
    if (clientIp) keys.push(`ip:${clientIp}`)
    if (token) keys.push(buildAssistedSellingTokenRateLimitKey(token))
    if (keys.length === 0) return null

    const message = await translateOrFallback(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK)
    for (const key of keys) {
      const limited = await checkRateLimit(limiter, config, key, message, { failClosed: true })
      if (!limited) continue
      if (limited.status === 503) return unavailableResponse()
      limited.headers.set('Cache-Control', 'no-store')
      return limited
    }
    return null
  } catch (error) {
    logger.error('Assisted-selling buyer rate limit check failed', { err: error, endpoint })
    getTelemetryRuntime()?.reportError(error, { module: 'assisted_selling', code: 'assisted_selling.rate_limit_failed' })
    return unavailableResponse()
  }
}
