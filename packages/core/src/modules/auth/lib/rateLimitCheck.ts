import { NextResponse } from 'next/server'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { checkRateLimit, getClientIp, RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_FALLBACK_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'

export interface CheckAuthRateLimitOptions {
  req: Request
  ipConfig: RateLimitConfig
  compoundConfig?: RateLimitConfig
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
 * Fail-open rate limit check for auth endpoints.
 * Layer 1: IP-only check with ipConfig.
 * Layer 2 (optional): compound IP + hashed identifier check with compoundConfig.
 */
export async function checkAuthRateLimit(options: CheckAuthRateLimitOptions): Promise<CheckAuthRateLimitResult> {
  try {
    const isIntegrationTestMode = process.env.OM_TEST_MODE === '1' && process.env.OM_TEST_AUTH_RATE_LIMIT_MODE === 'opt-in'
    if (isIntegrationTestMode) {
      const rateLimitHeader = options.req.headers.get('x-om-test-rate-limit')
      if (rateLimitHeader !== 'on') {
        return { error: null, compoundKey: null }
      }
    }

    const rateLimiterService = getCachedRateLimiterService()
    if (!rateLimiterService) return { error: null, compoundKey: null }

    const clientIp = getClientIp(options.req, rateLimiterService.trustProxyDepth)
<<<<<<< HEAD
    const clientKey = clientIp ?? RATE_LIMIT_FALLBACK_KEY
=======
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
>>>>>>> 5c10918d63 (fix(auth): group IPv6 /64 prefixes and add per-account and recipient rate limits (#13907) (#14226))

    const { translate } = await resolveTranslations()
    const errorMessage = translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK)

    const ipError = await checkRateLimit(rateLimiterService, options.ipConfig, clientKey, errorMessage)
    if (ipError) return { error: ipError, compoundKey: null }

<<<<<<< HEAD
    if (options.compoundConfig && options.compoundIdentifier) {
      const hash = computeEmailHash(options.compoundIdentifier)
      const compoundKey = `${clientKey}:${hash}`
      const compoundError = await checkRateLimit(rateLimiterService, options.compoundConfig, compoundKey, errorMessage)
=======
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
>>>>>>> 5c10918d63 (fix(auth): group IPv6 /64 prefixes and add per-account and recipient rate limits (#13907) (#14226))
      if (compoundError) return { error: compoundError, compoundKey }
      return { error: null, compoundKey }
    }

<<<<<<< HEAD
    return { error: null, compoundKey: null }
  } catch {
=======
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
>>>>>>> 5c10918d63 (fix(auth): group IPv6 /64 prefixes and add per-account and recipient rate limits (#13907) (#14226))
    return { error: null, compoundKey: null }
  }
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
