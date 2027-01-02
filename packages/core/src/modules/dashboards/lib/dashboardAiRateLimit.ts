import type { NextResponse } from 'next/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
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
import { reportDashboardsError } from './apiErrors'

const logger = createLogger('dashboards').child({ component: 'ai-rate-limit' })

const LIMITS = {
  prompt: { envName: 'DASHBOARDS_AI_PROMPT', defaults: { points: 20, duration: 60, keyPrefix: 'dashboards_ai_prompt' } },
  digest: { envName: 'DASHBOARDS_AI_DIGEST', defaults: { points: 20, duration: 60, keyPrefix: 'dashboards_ai_digest' } },
} as const

export type DashboardAiRateLimitKind = keyof typeof LIMITS

/**
 * Ceiling on dashboard model calls for one user within one tenant, counted across that user's sessions and API
 * keys; a key without a user has a ceiling of its own. `prompt` covers requests the user types,
 * `digest` covers the narrative the insights widget asks for on its own. Fail-open: when the limiter is not
 * registered or errors, the call proceeds. Returns a 429 response when the bucket is exhausted, otherwise null.
 */
export async function checkDashboardAiRateLimit(
  container: SoftResolver,
  kind: DashboardAiRateLimitKind,
  auth: Pick<NonNullable<AuthContext>, 'sub' | 'userId' | 'tenantId'>,
): Promise<NextResponse | null> {
  try {
    const rateLimiterService = tryResolve<RateLimiterService>(container, 'rateLimiterService')
    if (!rateLimiterService) return null
    const { envName, defaults } = LIMITS[kind]
    const { translate } = await resolveTranslations()
    return await checkRateLimit(
      rateLimiterService,
      readEndpointRateLimitConfig(envName, defaults),
      `${auth.userId ?? auth.sub}:${auth.tenantId ?? ''}`,
      translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
    )
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'unknown'
    logger.warn('Dashboard AI rate limit check failed open', { errorName, kind, tenantId: auth.tenantId })
    reportDashboardsError(new Error('[internal] dashboard_ai_rate_limit_unavailable'), 'ai_rate_limit_unavailable', { errorName, kind })
    return null
  }
}
