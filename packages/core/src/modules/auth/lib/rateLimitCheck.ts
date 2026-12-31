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
import { resolveVerifiedRateLimitClientId } from '@open-mercato/core/modules/auth/lib/rateLimitClientCookie'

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
   * When true and no trusted client IP is available, verify an HMAC-signed returning-client
   * cookie bound to the hashed identifier so returning browsers get an isolated rate-limit
   * bucket while anonymous callers remain strictly pre-auth limited on `global:<emailHash>`.
   */
  useSignedClientCookieWithoutTrustedIp?: boolean
  /** Raw identifier for compound key (e.g., email). Hashed internally before use. */
  compoundIdentifier?: string
  /** Optional per-account/per-recipient rate-limit config keyed solely by hashed identifier (independent of client IP). */
  accountConfig?: RateLimitConfig
  /**
   * When true, a returning browser presenting a valid HMAC-signed `om_rl_client` cookie
   * bound to the hashed identifier bypasses `accountConfig` so external multi-IP floods
   * cannot lock out returning staff browsers (#10695, #13907).
   */
  bypassAccountLimitWithSignedClientCookie?: boolean
}

export interface CheckAuthRateLimitResult {
  error: NextResponse | null
  compoundKey: string | null
  accountKey?: string | null
}

/**
 * Auth rate limiting fails open by default. Required shared enforcement fails closed.
 * Layer 1: IP check with ipConfig, or a shared fallback quota for anonymous clients.
 * Layer 2 (optional): compound IP + hashed identifier check with compoundConfig.
 * Opted-in anonymous clients check the identifier before consuming the fallback quota.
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
    const trimmedIdentifier = options.compoundIdentifier?.trim()
    const emailHash = (options.compoundConfig || options.accountConfig) && trimmedIdentifier
      ? computeEmailHash(trimmedIdentifier)
      : null
    const verifiedClientId = !clientIp && emailHash && options.useSignedClientCookieWithoutTrustedIp
      ? resolveVerifiedRateLimitClientId(options.req, emailHash)
      : null
    const bypassAccountLimit = Boolean(
      options.accountConfig
      && emailHash
      && options.bypassAccountLimitWithSignedClientCookie
      && (verifiedClientId ?? resolveVerifiedRateLimitClientId(options.req, emailHash)),
    )
    const clientKey = clientIp ?? (verifiedClientId ? `client:${verifiedClientId}` : RATE_LIMIT_FALLBACK_KEY)

    const { translate } = await resolveTranslations()
    const errorMessage = translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK)
    if (failClosed) unavailableMessage = translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)

    const enforcementOptions: [] | [CheckRateLimitOptions] = failClosed ? [{ failClosed, unavailableMessage }] : []
    const ipConfig = failClosed ? { ...options.ipConfig, requireShared: true } : options.ipConfig

    const compoundConfig = failClosed && options.compoundConfig
      ? { ...options.compoundConfig, requireShared: true }
      : options.compoundConfig
    const accountConfig = failClosed && options.accountConfig
      ? { ...options.accountConfig, requireShared: true }
      : options.accountConfig
    const compoundKey = options.compoundConfig && emailHash ? `${clientKey}:${emailHash}` : null
    const accountKey = accountConfig && emailHash ? emailHash : null
    const identifierFirst = !clientIp && !verifiedClientId && options.isolateByIdentifierWithoutTrustedIp
    let fallbackConsumed = false
    if (identifierFirst && compoundConfig && compoundKey) {
      const fallbackState = await rateLimiterService.get(clientKey, ipConfig).catch((error: unknown) => {
        reportTelemetryError(error, { module: 'auth', code: 'auth.fallback_rate_limit_read_failed' })
        return null
      })
      if (fallbackState && !fallbackState.allowed) {
        const fallbackError = await checkRateLimit(rateLimiterService, ipConfig, clientKey, errorMessage, ...enforcementOptions)
        if (failClosed && fallbackError?.status === 503) return reportRateLimitOutage(fallbackError)
        if (fallbackError) return { error: fallbackError, compoundKey: null }
        fallbackConsumed = true
      }

      const identifierError = await checkRateLimit(rateLimiterService, compoundConfig, compoundKey, errorMessage, ...enforcementOptions)
      if (failClosed && identifierError?.status === 503) return reportRateLimitOutage(identifierError)
      if (identifierError) return { error: identifierError, compoundKey }
    }

    if (!fallbackConsumed && (options.ipCheck !== 'untrusted-only' || !clientIp)) {
      const ipKey = verifiedClientId && options.isolateByIdentifierWithoutTrustedIp && compoundKey
        ? `identifier:${compoundKey}`
        : clientKey
      const ipError = await checkRateLimit(rateLimiterService, ipConfig, ipKey, errorMessage, ...enforcementOptions)
      if (failClosed && ipError?.status === 503) return reportRateLimitOutage(ipError)
      if (ipError) return { error: ipError, compoundKey: null }
    }

    if (!identifierFirst && compoundConfig && compoundKey) {
      const compoundError = await checkRateLimit(rateLimiterService, compoundConfig, compoundKey, errorMessage, ...enforcementOptions)
      if (failClosed && compoundError?.status === 503) return reportRateLimitOutage(compoundError)
      if (compoundError) return { error: compoundError, compoundKey }
    }

    if (accountConfig && accountKey && !bypassAccountLimit) {
      const accountError = await checkRateLimit(rateLimiterService, accountConfig, accountKey, errorMessage, ...enforcementOptions)
      if (failClosed && accountError?.status === 503) return reportRateLimitOutage(accountError)
      if (accountError) return { error: accountError, compoundKey, accountKey }
    }

    return options.accountConfig
      ? { error: null, compoundKey, accountKey }
      : { error: null, compoundKey }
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
