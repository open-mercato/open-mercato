import { randomUUID } from 'node:crypto'
import type { NextResponse } from 'next/server'
import type { CacheStrategy } from '@open-mercato/cache'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  checkRateLimit,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('customers').child({ component: 'email-thread-summary' })

const RATE_LIMIT_DEFAULTS = { points: 10, duration: 60, keyPrefix: 'crm_email_summary' } as const
const SINGLE_FLIGHT_TTL_MS = 45_000

/**
 * Ceiling on summary generation for one user within one tenant. Fail-open: when the
 * limiter is not registered or errors, generation proceeds unthrottled.
 * Returns a 429 response when the bucket is exhausted, otherwise null.
 */
export async function checkEmailThreadSummaryRateLimit(
  container: SoftResolver,
  identity: { userId: string; tenantId: string },
): Promise<NextResponse | null> {
  try {
    const rateLimiterService = tryResolve<RateLimiterService>(container, 'rateLimiterService')
    if (!rateLimiterService) return null
    const config = readEndpointRateLimitConfig('CRM_EMAIL_SUMMARY', RATE_LIMIT_DEFAULTS)
    const { translate } = await resolveTranslations()
    return await checkRateLimit(
      rateLimiterService,
      config,
      `${identity.userId}:${identity.tenantId}`,
      translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
    )
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'unknown'
    logger.warn('Email thread summary rate limit check failed open', { errorName, tenantId: identity.tenantId })
    getTelemetryRuntime()?.reportError(new Error('[internal] email_thread_summary_rate_limit_unavailable'), {
      module: 'customers',
      code: 'customers.email_thread_summary_rate_limit_unavailable',
      attributes: { errorName },
    })
    return null
  }
}

export type EmailThreadSummaryFlightKey = {
  tenantId: string
  organizationId: string
  entityId: string
  messageSetDigest: string
  locale: string
}

export type EmailThreadSummaryFlight = { acquired: false } | { acquired: true; release: () => Promise<void> }

function reportFlightUnavailable(error: unknown, step: 'resolve' | 'acquire' | 'release'): void {
  const errorName = error instanceof Error ? error.name : 'unknown'
  logger.warn('Email thread summary single-flight marker unavailable', { errorName, step })
  getTelemetryRuntime()?.reportError(new Error('[internal] email_thread_summary_flight_unavailable'), {
    module: 'customers',
    code: 'customers.email_thread_summary_flight_unavailable',
    attributes: { errorName, step },
  })
}

/**
 * Best-effort single-flight marker for one summary key, so a second click on
 * the same thread does not start a second model call while the first runs.
 * The cache has no set-if-absent, so two concurrent misses can both acquire;
 * the rate limit bounds them and the unique index decides the winner. Without
 * a cache the marker is skipped. `release` removes the marker only while it
 * still holds this request's token.
 */
export async function acquireEmailThreadSummaryFlight(
  container: SoftResolver,
  key: EmailThreadSummaryFlightKey,
): Promise<EmailThreadSummaryFlight> {
  const unguarded: EmailThreadSummaryFlight = { acquired: true, release: async () => undefined }
  let cache: CacheStrategy | undefined
  try {
    cache = tryResolve<CacheStrategy>(container, 'cache')
  } catch (error) {
    reportFlightUnavailable(error, 'resolve')
    return unguarded
  }
  if (!cache) return unguarded
  const activeCache = cache
  const cacheKey = [
    'customers:email-thread-summary:inflight',
    key.tenantId,
    key.organizationId,
    key.entityId,
    key.messageSetDigest,
    key.locale,
  ].join(':')
  const token = randomUUID()
  try {
    if (await activeCache.get(cacheKey)) return { acquired: false }
    await activeCache.set(cacheKey, token, { ttl: SINGLE_FLIGHT_TTL_MS })
  } catch (error) {
    reportFlightUnavailable(error, 'acquire')
    return unguarded
  }
  return {
    acquired: true,
    release: async () => {
      try {
        if ((await activeCache.get(cacheKey)) === token) await activeCache.delete(cacheKey)
      } catch (error) {
        reportFlightUnavailable(error, 'release')
      }
    },
  }
}
