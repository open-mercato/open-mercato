import { NextResponse } from 'next/server'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import {
  checkRateLimit,
  type CheckRateLimitOptions,
  getClientIp,
  rateLimitUnavailableResponse,
  resolveRateLimiterService,
  shouldBypassRateLimitInTestMode,
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_FALLBACK_KEY,
  RATE_LIMIT_UNAVAILABLE_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { readRateLimitEnabled } from '@open-mercato/shared/lib/ratelimit/config'
import { getRateLimitRequestTelemetryContext } from '@open-mercato/shared/lib/ratelimit/telemetryContext'
import {
  hasTelemetryMetricConsumer,
  hasTelemetryRateLimitObserver,
  recordTelemetryRateLimitEvent,
  reportTelemetryError,
} from '@open-mercato/shared/lib/telemetry/runtime'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { resolveVerifiedRateLimitClientId } from '@open-mercato/core/modules/auth/lib/rateLimitClientCookie'

const logger = createLogger('auth')
let warnedTrustProxyDepthZero = false
const DEFAULT_DIRECT_MODE_SLOWDOWN_MS = 250
const MAX_DIRECT_MODE_SLOWDOWN_STEPS = 4
const MAX_DIRECT_MODE_SLOWDOWN_MS = 1000
const DIRECT_MODE_BURST_WARN_INTERVAL_MS = 60_000
const MAX_DIRECT_MODE_WARN_KEYS = 64
const directModeBurstWarnedAt = new Map<string, number>()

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

/** @internal Reset throttled direct-mode burst warnings in unit tests. */
export function resetDirectModeBurstWarning(): void {
  directModeBurstWarnedAt.clear()
}

function resolveDirectModeSlowdownBaseMs(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
    return Math.min(Math.floor(override), MAX_DIRECT_MODE_SLOWDOWN_MS)
  }
  const raw = process.env.RATE_LIMIT_DIRECT_MODE_SLOWDOWN_MS
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(Math.floor(parsed), MAX_DIRECT_MODE_SLOWDOWN_MS)
    }
  }
  return DEFAULT_DIRECT_MODE_SLOWDOWN_MS
}

function computeDirectModeSlowdownDelayMs(
  baseMs: number,
  consumedPoints: number,
  limitPoints: number,
): number {
  if (baseMs <= 0) return 0
  const overage = Math.max(1, consumedPoints - limitPoints)
  const step = Math.min(overage, MAX_DIRECT_MODE_SLOWDOWN_STEPS)
  return Math.min(baseMs * step, MAX_DIRECT_MODE_SLOWDOWN_MS)
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function warnDirectModeBurstThrottled(
  keyPrefix: string,
  limit: number,
  consumedPoints: number,
  delayMs: number,
): void {
  const now = Date.now()
  const lastWarned = directModeBurstWarnedAt.get(keyPrefix)
  if (lastWarned !== undefined && now - lastWarned < DIRECT_MODE_BURST_WARN_INTERVAL_MS) {
    return
  }
  if (!directModeBurstWarnedAt.has(keyPrefix) && directModeBurstWarnedAt.size >= MAX_DIRECT_MODE_WARN_KEYS) {
    const oldestKey = directModeBurstWarnedAt.keys().next().value
    if (oldestKey !== undefined) directModeBurstWarnedAt.delete(oldestKey)
  }
  directModeBurstWarnedAt.set(keyPrefix, now)
  try {
    logger.warn(
      'Direct-mode auth rate-limit threshold exceeded across distinct identifiers; applying bounded slowdown instead of global lockout. Set RATE_LIMIT_TRUST_PROXY_DEPTH to your trusted reverse-proxy hop count if deployed behind a proxy.',
      {
        code: 'auth.rate_limit_direct_mode_burst',
        keyPrefix,
        limit,
        consumedPoints,
        delayMs,
      },
    )
  } catch {
    // Never let warning logs disrupt rate-limit checks.
  }
}

function isSameRateLimitConfig(a: RateLimitConfig, b: RateLimitConfig): boolean {
  return (
    a.keyPrefix === b.keyPrefix
    && a.points === b.points
    && a.duration === b.duration
    && a.blockDuration === b.blockDuration
    && Boolean(a.requireShared) === Boolean(b.requireShared)
  )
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
  /**
   * Controls what happens when no trusted client IP is available (`RATE_LIMIT_TRUST_PROXY_DEPTH=0`),
   * `isolateByIdentifierWithoutTrustedIp` is true, an identifier is present, and the shared anonymous
   * fallback quota (`global`) is exceeded across distinct identifiers:
   * - `'block'` (default): hard-refuse with HTTP 429 once the shared `global` quota is full.
   * - `'slowdown'`: enforce hard HTTP 429 pre-auth per identifier (`global:<identifierHash>` and
   *   `identifier:global:<identifierHash>`, plus `accountConfig` when set), and when the shared
   *   anonymous `global` threshold is exceeded across distinct identifiers, log a throttled warning
   *   and apply a bounded progressive delay instead of locking out unrelated users (#14949).
   */
  directModeFallbackMode?: 'block' | 'slowdown'
  /**
   * Optional base delay in milliseconds per overflow step when `directModeFallbackMode === 'slowdown'`.
   * Overrides `RATE_LIMIT_DIRECT_MODE_SLOWDOWN_MS` (default 250ms, capped at 1000ms). Set to `0` to disable delay.
   */
  directModeSlowdownDelayMs?: number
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

    if (shouldBypassRateLimitInTestMode(options.req, process.env, 'OM_TEST_AUTH_RATE_LIMIT_MODE')) {
      return { error: null, compoundKey: null }
    }

    const rateLimiterService = resolveRateLimiterService({
      rateLimiterService: getCachedRateLimiterService(),
    })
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
    const useDirectModeSlowdown = Boolean(
      identifierFirst
      && compoundConfig
      && compoundKey
      && options.directModeFallbackMode === 'slowdown',
    )
    if (useDirectModeSlowdown && compoundConfig && compoundKey) {
      // Short-circuit already-aborted requests before allocating per-identifier buckets or
      // proceeding to downstream DB/password-hashing work.
      if (options.req.signal?.aborted) {
        return { error: new NextResponse(null, { status: 408 }), compoundKey: null }
      }

      const sameConfig = isSameRateLimitConfig(ipConfig, compoundConfig)
      const checkIpBeforeCompound = !sameConfig && ipConfig.points < compoundConfig.points
      if (checkIpBeforeCompound) {
        const ipError = await checkRateLimit(
          rateLimiterService,
          ipConfig,
          `identifier:${compoundKey}`,
          errorMessage,
          ...enforcementOptions,
        )
        if (failClosed && ipError?.status === 503) return reportRateLimitOutage(ipError)
        if (ipError) return { error: ipError, compoundKey }
      }

      const identifierError = await checkRateLimit(rateLimiterService, compoundConfig, compoundKey, errorMessage, ...enforcementOptions)
      if (failClosed && identifierError?.status === 503) return reportRateLimitOutage(identifierError)
      if (identifierError) return { error: identifierError, compoundKey }

      if (!sameConfig && !checkIpBeforeCompound) {
        const ipError = await checkRateLimit(
          rateLimiterService,
          ipConfig,
          `identifier:${compoundKey}`,
          errorMessage,
          ...enforcementOptions,
        )
        if (failClosed && ipError?.status === 503) return reportRateLimitOutage(ipError)
        if (ipError) return { error: ipError, compoundKey }
      }

      if (accountConfig && accountKey && !bypassAccountLimit) {
        const accountError = await checkRateLimit(rateLimiterService, accountConfig, accountKey, errorMessage, ...enforcementOptions)
        if (failClosed && accountError?.status === 503) return reportRateLimitOutage(accountError)
        if (accountError) return { error: accountError, compoundKey, accountKey }
      }

      // Cross-account burst monitor: never globally locks out unrelated identifiers at
      // trustProxyDepth=0, while still detecting cross-account spraying, warning operators,
      // and applying a bounded progressive slowdown (#14949).
      if (typeof rateLimiterService.consume === 'function') {
        let fallbackResult: Awaited<ReturnType<typeof rateLimiterService.consume>> | null = null
        try {
          fallbackResult = await rateLimiterService.consume(clientKey, ipConfig)
        } catch (error) {
          if (failClosed) return reportRateLimitOutage(rateLimitUnavailableResponse(unavailableMessage))
          reportTelemetryError(error, { module: 'auth', code: 'auth.fallback_rate_limit_consume_failed' })
        }
        if (fallbackResult) {
          if (fallbackResult.degraded) {
            if (failClosed) {
              return reportRateLimitOutage(rateLimitUnavailableResponse(unavailableMessage))
            }
            const telemetryActive =
              (typeof hasTelemetryRateLimitObserver === 'function' && hasTelemetryRateLimitObserver())
              || (typeof hasTelemetryMetricConsumer === 'function' && hasTelemetryMetricConsumer())
            if (telemetryActive && typeof recordTelemetryRateLimitEvent === 'function') {
              const ctx = getRateLimitRequestTelemetryContext()
              if (!ctx?.skipApm) {
                recordTelemetryRateLimitEvent({
                  outcome: 'fail_open_degraded',
                  source: 'store',
                  policyKey: ipConfig.keyPrefix?.trim() || 'default',
                  providerId: typeof rateLimiterService.strategyLabel === 'string'
                    ? rateLimiterService.strategyLabel
                    : undefined,
                  route: ctx?.route ?? '<unscoped>',
                  method: ctx?.method ?? 'UNKNOWN',
                  moduleId: ctx?.moduleId,
                  tenantId: ctx?.tenantId ?? null,
                  organizationId: ctx?.organizationId ?? null,
                  clientKey,
                  clientKindHint: 'fallback',
                  reason: 'store_degraded',
                })
              }
            }
          }
          if (!fallbackResult.allowed) {
            const baseMs = resolveDirectModeSlowdownBaseMs(options.directModeSlowdownDelayMs)
            const delayMs = computeDirectModeSlowdownDelayMs(baseMs, fallbackResult.consumedPoints, ipConfig.points)
            warnDirectModeBurstThrottled(
              ipConfig.keyPrefix ?? 'default',
              ipConfig.points,
              fallbackResult.consumedPoints,
              delayMs,
            )
            await waitWithAbort(delayMs, options.req.signal)
            // Never let a client bypass slowdown by disconnecting mid-wait and still running
            // downstream DB lookups or password hashing.
            if (options.req.signal?.aborted) {
              return { error: new NextResponse(null, { status: 408 }), compoundKey: null }
            }
          }
        }
      } else if (failClosed) {
        return reportRateLimitOutage(rateLimitUnavailableResponse(unavailableMessage))
      }

      return options.accountConfig
        ? { error: null, compoundKey, accountKey }
        : { error: null, compoundKey }
    }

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

    const skipDuplicateTrustedCompound = Boolean(
      clientIp
      && options.ipCheck !== 'untrusted-only'
      && compoundConfig
      && isSameRateLimitConfig(ipConfig, compoundConfig),
    )
    if (!identifierFirst && !skipDuplicateTrustedCompound && compoundConfig && compoundKey) {
      const compoundError = await checkRateLimit(rateLimiterService, compoundConfig, compoundKey, errorMessage, ...enforcementOptions)
      if (failClosed && compoundError?.status === 503) return reportRateLimitOutage(compoundError)
      if (compoundError) return { error: compoundError, compoundKey }
    }

    if (accountConfig && accountKey && !bypassAccountLimit) {
      const accountError = await checkRateLimit(rateLimiterService, accountConfig, accountKey, errorMessage, ...enforcementOptions)
      if (failClosed && accountError?.status === 503) return reportRateLimitOutage(accountError)
      if (accountError) return { error: accountError, compoundKey, accountKey }
    }

    const returnedCompoundKey = skipDuplicateTrustedCompound ? null : compoundKey
    return options.accountConfig
      ? { error: null, compoundKey: returnedCompoundKey, accountKey }
      : { error: null, compoundKey: returnedCompoundKey }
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
