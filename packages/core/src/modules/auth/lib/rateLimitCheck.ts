import type { NextResponse } from 'next/server'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import {
  checkRateLimit,
  type CheckRateLimitOptions,
  getClientIp,
  rateLimitUnavailableResponse,
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_FALLBACK_KEY,
  RATE_LIMIT_UNAVAILABLE_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { readRateLimitEnabled } from '@open-mercato/shared/lib/ratelimit/config'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'

export interface CheckAuthRateLimitOptions {
  req: Request
  requireShared?: boolean
  ipConfig: RateLimitConfig
  ipCheck?: 'trusted-only' | 'untrusted-only'
  compoundConfig?: RateLimitConfig
  isolateByIdentifierWithoutTrustedIp?: boolean
  /** Raw identifier for compound key (e.g., email). Hashed internally before use. */
  compoundIdentifier?: string
}

export interface CheckAuthRateLimitResult {
  error: NextResponse | null
  compoundKey: string | null
}

/**
 * Auth rate limiting fails open by default. Required shared enforcement fails closed.
 * Layer 1: IP check with ipConfig. Opted-in callers with an identifier but no
 * trusted address scope this limit to the identifier.
 * Layer 2 (optional): compound IP + hashed identifier check with compoundConfig.
 */
export async function checkAuthRateLimit(options: CheckAuthRateLimitOptions): Promise<CheckAuthRateLimitResult> {
  const failClosed = options.requireShared === true
  let unavailableMessage = RATE_LIMIT_UNAVAILABLE_FALLBACK
  try {
    if (failClosed && !readRateLimitEnabled()) return { error: null, compoundKey: null }

    const isIntegrationTestMode = process.env.NODE_ENV !== 'production'
      && parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)
      && process.env.OM_TEST_MODE === '1'
      && process.env.OM_TEST_AUTH_RATE_LIMIT_MODE === 'opt-in'
    if (isIntegrationTestMode) {
      const rateLimitHeader = options.req.headers.get('x-om-test-rate-limit')
      if (rateLimitHeader !== 'on') {
        return { error: null, compoundKey: null }
      }
    }

    const rateLimiterService = getCachedRateLimiterService()
    if (!rateLimiterService) {
      if (!failClosed) return { error: null, compoundKey: null }
      const { translate } = await resolveTranslations()
      return reportRateLimitOutage(rateLimitUnavailableResponse(
        translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK),
      ))
    }

    const clientIp = getClientIp(options.req, rateLimiterService.trustProxyDepth)
    if (options.ipCheck === 'trusted-only' && !clientIp) {
      return { error: null, compoundKey: null }
    }
    const clientKey = clientIp ?? RATE_LIMIT_FALLBACK_KEY

    const { translate } = await resolveTranslations()
    const errorMessage = translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK)
    if (failClosed) unavailableMessage = translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)

    const enforcementOptions: [] | [CheckRateLimitOptions] = failClosed ? [{ failClosed, unavailableMessage }] : []
    const ipConfig = failClosed ? { ...options.ipConfig, requireShared: true } : options.ipConfig

    const compoundKey = options.compoundConfig && options.compoundIdentifier
      ? `${clientKey}:${computeEmailHash(options.compoundIdentifier)}`
      : null
    const ipKey = !clientIp && options.isolateByIdentifierWithoutTrustedIp && compoundKey
      ? `identifier:${compoundKey}`
      : clientKey
    if (options.ipCheck !== 'untrusted-only' || !clientIp) {
      const ipError = await checkRateLimit(rateLimiterService, ipConfig, ipKey, errorMessage, ...enforcementOptions)
      if (failClosed && ipError?.status === 503) return reportRateLimitOutage(ipError)
      if (ipError) return { error: ipError, compoundKey: null }
    }

    if (options.compoundConfig && compoundKey) {
      const compoundConfig = failClosed ? { ...options.compoundConfig, requireShared: true } : options.compoundConfig
      const compoundError = await checkRateLimit(rateLimiterService, compoundConfig, compoundKey, errorMessage, ...enforcementOptions)
      if (failClosed && compoundError?.status === 503) return reportRateLimitOutage(compoundError)
      if (compoundError) return { error: compoundError, compoundKey }
      return { error: null, compoundKey }
    }

    return { error: null, compoundKey: null }
  } catch (error) {
    if (failClosed) return reportRateLimitOutage(rateLimitUnavailableResponse(unavailableMessage))
    reportTelemetryError(error, { module: 'auth', code: 'auth.rate_limit_failed' })
    return { error: null, compoundKey: null }
  }
}

function reportRateLimitOutage(response: NextResponse): CheckAuthRateLimitResult {
  reportTelemetryError(new Error('[internal] Staff sign-in rate limiter unavailable'), {
    module: 'auth',
    code: 'auth.staff_login_rate_limit_unavailable',
  })
  return { error: response, compoundKey: null }
}

/**
 * Best-effort reset of a compound rate-limit key after successful authentication.
 * Never throws — wrapped in try/catch.
 */
export async function resetAuthRateLimit(compoundKey: string, config: RateLimitConfig): Promise<void> {
  try {
    const rateLimiterService = getCachedRateLimiterService()
    if (rateLimiterService) {
      await rateLimiterService.delete(compoundKey, config)
    }
  } catch {
    // best-effort — don't fail the request if counter reset fails
  }
}
