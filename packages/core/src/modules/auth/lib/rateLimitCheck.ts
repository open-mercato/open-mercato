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
import { createLogger } from '@open-mercato/shared/lib/logger'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'

const logger = createLogger('auth')
let warnedTrustProxyDepthZero = false

function warnTrustProxyDepthZeroOnce(trustProxyDepth: number): void {
  if (warnedTrustProxyDepthZero) return
  if (process.env.NODE_ENV !== 'production') return
  if (trustProxyDepth !== 0) return
  warnedTrustProxyDepthZero = true
  try {
    logger.warn(
      'RATE_LIMIT_TRUST_PROXY_DEPTH is 0 in production; forwarding headers are ignored and auth rate limiting runs in direct-mode fallback. Set RATE_LIMIT_TRUST_PROXY_DEPTH to your trusted reverse-proxy hop count if deployed behind a proxy.',
      { code: 'auth.rate_limit_trust_proxy_depth_zero', trustProxyDepth },
    )
  } catch {
    // Never let warning logs disrupt rate-limit checks.
  }
}

/** @internal Reset the one-time trustProxyDepth=0 production warning flag in unit tests. */
export function resetTrustProxyDepthWarning(): void {
  warnedTrustProxyDepthZero = false
}

export interface CheckAuthRateLimitOptions {
  req: Request
  requireShared?: boolean
  ipConfig: RateLimitConfig
  ipCheck?: 'trusted-only' | 'untrusted-only'
  compoundConfig?: RateLimitConfig
  isolateByIdentifierWithoutTrustedIp?: boolean
  /**
   * When true and no trusted client IP is available, skip consuming compoundConfig pre-auth
   * and return `compoundDeferred: true` so the caller can enforce it only on failed attempts.
   */
  deferCompoundWithoutTrustedIp?: boolean
  /** Raw identifier for compound key (e.g., email). Hashed internally before use. */
  compoundIdentifier?: string
}

export interface CheckAuthRateLimitResult {
  error: NextResponse | null
  compoundKey: string | null
  /** True when compoundConfig was deferred because no trusted client IP was available. */
  compoundDeferred?: boolean
}

export interface ConsumeAuthCompoundRateLimitOptions {
  compoundKey: string
  compoundConfig: RateLimitConfig
  requireShared?: boolean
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

    warnTrustProxyDepthZeroOnce(rateLimiterService.trustProxyDepth)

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
      if (!clientIp && options.deferCompoundWithoutTrustedIp) {
        return { error: null, compoundKey, compoundDeferred: true }
      }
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

/**
 * Consume a deferred compound rate-limit bucket (used on failed authentication attempts
 * when no trusted client IP was available pre-auth). Returns a 429/503 response when blocked
 * or unavailable under fail-closed mode, or null when allowed.
 */
export async function consumeAuthCompoundRateLimit(
  options: ConsumeAuthCompoundRateLimitOptions,
): Promise<NextResponse | null> {
  const failClosed = options.requireShared === true
  let unavailableMessage = RATE_LIMIT_UNAVAILABLE_FALLBACK
  try {
    if (failClosed && !readRateLimitEnabled()) return null

    const rateLimiterService = getCachedRateLimiterService()
    if (!rateLimiterService) {
      if (!failClosed) return null
      const { translate } = await resolveTranslations()
      return reportRateLimitOutage(rateLimitUnavailableResponse(
        translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK),
      )).error
    }

    const { translate } = await resolveTranslations()
    const errorMessage = translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK)
    if (failClosed) unavailableMessage = translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)

    const enforcementOptions: [] | [CheckRateLimitOptions] = failClosed ? [{ failClosed, unavailableMessage }] : []
    const compoundConfig = failClosed ? { ...options.compoundConfig, requireShared: true } : options.compoundConfig
    const compoundError = await checkRateLimit(
      rateLimiterService,
      compoundConfig,
      options.compoundKey,
      errorMessage,
      ...enforcementOptions,
    )
    if (failClosed && compoundError?.status === 503) return reportRateLimitOutage(compoundError).error
    return compoundError
  } catch (error) {
    if (failClosed) return reportRateLimitOutage(rateLimitUnavailableResponse(unavailableMessage)).error
    reportTelemetryError(error, { module: 'auth', code: 'auth.rate_limit_failed' })
    return null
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
