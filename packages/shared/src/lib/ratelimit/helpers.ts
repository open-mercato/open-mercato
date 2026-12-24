import { NextResponse } from 'next/server.js'
import { z } from 'zod'
import { parseBooleanWithDefault } from '../boolean'
import { getRequestScopeContainer } from '../di/request-scope'
import { resolveTranslations } from '../i18n/server'
import {
  getTelemetryRuntime,
  hasTelemetryMetricConsumer,
  hasTelemetryRateLimitObserver,
  recordTelemetryRateLimitEvent,
  reportTelemetryError,
  type TelemetryRateLimitClientKindHint,
  type TelemetryRateLimitOutcome,
} from '../telemetry/runtime'
import { readRateLimitEnabled } from './config'
import {
  getRateLimitRequestTelemetryContext,
  markRateLimitRequestObserved,
  markRateLimitUnavailableObserved,
} from './telemetryContext'
import type { RateLimitConfig } from './types'
import type { RateLimiterService } from './service'

import {
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_FALLBACK_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from './messages'

export {
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_FALLBACK_KEY,
  RATE_LIMIT_UNAVAILABLE_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
} from './messages'

export const TEST_RATE_LIMIT_HEADER = 'x-om-test-rate-limit'
const RATE_LIMITER_GLOBAL_KEY = '__openMercatoRateLimiterService__'
const RATE_LIMITER_RESOLVER_KEY = '__openMercatoRateLimiterResolver__'

export type RateLimiterContainer = {
  resolve: (name: string, options?: { allowUnregistered?: boolean }) => unknown
  hasRegistration?: (name: string) => boolean
}

export type RateLimiterResolver = () => RateLimiterService | null

/**
 * Registers the lazy process-wide rate limiter getter (wired by `@open-mercato/core/bootstrap`)
 * so `@open-mercato/shared` can resolve the singleton without importing core bootstrap.
 */
export function setRateLimiterResolver(resolver: RateLimiterResolver | null): void {
  const globals = globalThis as Record<string, unknown>
  if (resolver) {
    globals[RATE_LIMITER_RESOLVER_KEY] = resolver
  } else {
    delete globals[RATE_LIMITER_RESOLVER_KEY]
  }
}

function resolveRateLimiterFromContainer(container: RateLimiterContainer): RateLimiterService | null {
  if (typeof container.hasRegistration === 'function' && !container.hasRegistration('rateLimiterService')) {
    return null
  }
  try {
    return (container.resolve('rateLimiterService', { allowUnregistered: true }) as RateLimiterService | null | undefined) ?? null
  } catch {
    return null
  }
}

export const DEFAULT_TEST_RATE_LIMIT_OPT_IN_ENV = 'OM_TEST_IP_RATE_LIMIT_MODE'

/**
 * Resolve `rateLimiterService` without importing `@open-mercato/core/bootstrap`.
 *
 * Precedence:
 * 1. Explicit `options.rateLimiterService` (including explicit `null` to treat as absent)
 * 2. Explicit non-null `options.container` (strictly scoped to that container — never leaks from global state; `container: null` falls through to ambient resolution)
 * 3. Current request-scope DI container (`getRequestScopeContainer()`)
 * 4. Cached global singleton (`globalThis.__openMercatoRateLimiterService__`)
 * 5. Registered lazy resolver (`setRateLimiterResolver`)
 */
export function resolveRateLimiterService(
  options: {
    container?: RateLimiterContainer | null
    rateLimiterService?: RateLimiterService | null
  } = {},
): RateLimiterService | null {
  if (options.rateLimiterService !== undefined) {
    return options.rateLimiterService
  }
  if (options.container !== undefined && options.container !== null) {
    return resolveRateLimiterFromContainer(options.container)
  }
  const scoped = getRequestScopeContainer()
  if (scoped) {
    const fromScope = resolveRateLimiterFromContainer(scoped)
    if (fromScope) return fromScope
  }
  const globals = globalThis as Record<string, unknown>
  const cached = globals[RATE_LIMITER_GLOBAL_KEY] as RateLimiterService | null | undefined
  if (cached) return cached
  const resolver = globals[RATE_LIMITER_RESOLVER_KEY] as RateLimiterResolver | undefined
  if (typeof resolver === 'function') {
    return resolver() ?? null
  }
  return null
}

/**
 * Single test-mode escape hatch for IP and auth rate-limit enforcement.
 * Never bypasses in production (`NODE_ENV === 'production'`).
 *
 * Returns `true` when `OM_INTEGRATION_TEST` is truthy, `OM_TEST_MODE === '1'`,
 * `env[optInEnvVar] === 'opt-in'`, and the request does not include
 * `x-om-test-rate-limit: on`.
 *
 * Defaults to `OM_TEST_IP_RATE_LIMIT_MODE` (distinct from `OM_TEST_RATE_LIMIT_MODE`,
 * which `readRateLimitEnabled()` uses to enable/disable the limiter globally in
 * integration tests).
 */
export function shouldBypassRateLimitInTestMode(
  req: Request,
  env: Record<string, string | undefined> = process.env,
  optInEnvVar: string = DEFAULT_TEST_RATE_LIMIT_OPT_IN_ENV,
): boolean {
  if (env.NODE_ENV === 'production') return false
  if (!parseBooleanWithDefault(env.OM_INTEGRATION_TEST, false)) return false
  if (env.OM_TEST_MODE !== '1') return false
  if (env[optInEnvVar] !== 'opt-in') return false
  return req.headers.get(TEST_RATE_LIMIT_HEADER) !== 'on'
}

export const rateLimitErrorSchema = z.object({
  error: z.string().describe('Rate limit exceeded message'),
})

export type CheckRateLimitOptions = {
  /**
   * Reject with 503 when the limiter could not reach its backing store, instead of
   * letting the request through uncounted. Use on state-mutating endpoints, where an
   * unenforced limit is worse than a rejected request.
   */
  failClosed?: boolean
  /** Body message for the 503 emitted by `failClosed`. */
  unavailableMessage?: string
}

export type EnforceIpRateLimitOptions = {
  /** Optional DI container to resolve `rateLimiterService` from (strictly scoped when provided). */
  container?: RateLimiterContainer | null
  /** Optional pre-resolved limiter instance (or explicit `null` to treat as absent). */
  rateLimiterService?: RateLimiterService | null
  /**
   * When true, a missing (while rate limiting is enabled), degraded, or throwing limiter
   * yields 503 instead of allowing the request through. Defaults to `false` (fail-open).
   */
  failClosed?: boolean
  /** Body message for the 503 emitted by `failClosed`. */
  unavailableMessage?: string
  /** Override for the 429 error message (defaults to translated `api.errors.rateLimit`). */
  errorMessage?: string
  /**
   * Explicit bucket key or builder receiving the extracted client IP (or `null` when unavailable).
   * Return `null` from the builder to skip rate limiting for the request.
   */
  key?: string | ((clientIp: string | null) => string | null)
  /** Bucket key used when no trusted client IP can be extracted and `key` is omitted. */
  fallbackKey?: string
  /** Optional prefix prepended as `${keyPrefix}:${resolvedKey}`. */
  keyPrefix?: string
  /** Env var checked for `'opt-in'` under integration test mode (default `'OM_TEST_IP_RATE_LIMIT_MODE'`). */
  testModeEnvVar?: string
  /** Optional telemetry module name for sanitized failure reporting. */
  telemetryModule?: string
  /** Optional telemetry error code for sanitized failure reporting. */
  telemetryCode?: string
  /** Optional telemetry attributes attached to failure reports. */
  telemetryAttributes?: Record<string, string | number | boolean | undefined>
  /** Optional diagnostic hook invoked when no rate limiter service is registered. */
  onMissingRateLimiter?: () => void
  /** Optional diagnostic hook invoked when the rate limiter check throws unexpectedly. */
  onError?: (error: unknown) => void
  /** Optional diagnostic hook invoked when reporting a rate limiter error to telemetry throws. */
  onTelemetryError?: (telemetryError: unknown, originalError: unknown) => void
}

function isRateLimitTelemetryActive(): boolean {
  return (
    (typeof hasTelemetryRateLimitObserver === 'function' && hasTelemetryRateLimitObserver())
    || (typeof hasTelemetryMetricConsumer === 'function' && hasTelemetryMetricConsumer())
  )
}

function buildRateLimitUnavailableResponse(message = RATE_LIMIT_UNAVAILABLE_FALLBACK): NextResponse {
  return NextResponse.json({ error: message }, { status: 503 })
}

type StoreTelemetryEmission = {
  outcome: TelemetryRateLimitOutcome
  policyKey: string
  providerId?: string
  clientKey?: string | null
  clientKindHint?: TelemetryRateLimitClientKindHint
  retryAfterSec?: number
  reason?: string
  markObserved: boolean
}

function emitStoreRateLimitTelemetry(emission: StoreTelemetryEmission): void {
  if (!isRateLimitTelemetryActive() || typeof recordTelemetryRateLimitEvent !== 'function') return
  const ctx = getRateLimitRequestTelemetryContext()
  if (ctx?.skipApm) return
  recordTelemetryRateLimitEvent({
    outcome: emission.outcome,
    source: 'store',
    policyKey: emission.policyKey,
    providerId: emission.providerId,
    route: ctx?.route ?? '<unscoped>',
    method: ctx?.method ?? 'UNKNOWN',
    moduleId: ctx?.moduleId,
    tenantId: ctx?.tenantId ?? null,
    organizationId: ctx?.organizationId ?? null,
    clientKey: emission.clientKey,
    clientKindHint: emission.clientKindHint,
    retryAfterSec: emission.retryAfterSec,
    reason: emission.reason,
  })
  if (emission.markObserved) {
    if (emission.outcome === 'fail_closed_503') {
      markRateLimitUnavailableObserved()
    } else if (emission.outcome === 'limited_429') {
      markRateLimitRequestObserved()
    }
  }
}

export function rateLimitUnavailableResponse(message = RATE_LIMIT_UNAVAILABLE_FALLBACK): NextResponse {
  if (isRateLimitTelemetryActive() && typeof recordTelemetryRateLimitEvent === 'function') {
    const ctx = getRateLimitRequestTelemetryContext()
    if (!ctx?.skipApm && !ctx?.rateLimitUnavailableObserved) {
      recordTelemetryRateLimitEvent({
        outcome: 'fail_closed_503',
        source: 'store',
        policyKey: 'rate_limit_unavailable',
        route: ctx?.route ?? '<unscoped>',
        method: ctx?.method ?? 'UNKNOWN',
        moduleId: ctx?.moduleId,
        tenantId: ctx?.tenantId ?? null,
        organizationId: ctx?.organizationId ?? null,
        reason: 'rate_limit_unavailable',
      })
      markRateLimitUnavailableObserved()
    }
  }
  return buildRateLimitUnavailableResponse(message)
}

/**
 * Cross-cutting IP rate-limit preamble for API routes.
 *
 * Call this at the top of a route handler — BEFORE body parsing or zod validation — so
 * malformed input cannot bypass the limiter. Resolves `rateLimiterService` through DI
 * (without importing `@open-mercato/core/bootstrap`), honors the unified test-mode escape
 * hatch, extracts the client IP using `trustProxyDepth`, translates `api.errors.rateLimit`,
 * and returns a 429 (or 503 under `failClosed`) response, or `null` to allow the request.
 *
 * Defaults to **fail-open**: a missing, degraded, or throwing limiter lets the request
 * through instead of returning 500. Pass `{ failClosed: true }` on endpoints where an
 * unenforced limit must reject with 503.
 */
export async function enforceIpRateLimit(
  req: Request,
  config: RateLimitConfig,
  options: EnforceIpRateLimitOptions = {},
): Promise<NextResponse | null> {
  const failClosed = options.failClosed === true
  if (shouldBypassRateLimitInTestMode(req, process.env, options.testModeEnvVar)) {
    return null
  }
  if (failClosed && !readRateLimitEnabled()) {
    return null
  }

  let unavailableMessage = options.unavailableMessage ?? RATE_LIMIT_UNAVAILABLE_FALLBACK
  let unavailableResolved = Boolean(options.unavailableMessage)
  const reportFailure = (error: unknown) => {
    if (!options.telemetryModule || !options.telemetryCode) return
    try {
      const payload = failClosed ? new Error('[internal] Rate limiter unavailable') : error
      const attrs = options.telemetryAttributes
        ? { module: options.telemetryModule, code: options.telemetryCode, attributes: options.telemetryAttributes }
        : { module: options.telemetryModule, code: options.telemetryCode }
      if (typeof reportTelemetryError === 'function') {
        reportTelemetryError(payload, attrs)
      } else if (typeof getTelemetryRuntime === 'function') {
        getTelemetryRuntime()?.reportError(payload, attrs)
      }
    } catch (telemetryError) {
      try {
        options.onTelemetryError?.(telemetryError, error)
      } catch {
        // Telemetry must never disrupt rate-limit decisions.
      }
    }
  }
  let resolvedService: RateLimiterService | null = null
  let extractedClientIp: string | null = null
  let telemetryClientKey: string | null = null
  let telemetryClientKindHint: TelemetryRateLimitClientKindHint | undefined
  const policyKey = config.keyPrefix?.trim() || 'default'
  try {
    const rateLimiterService = resolveRateLimiterService(options)
    resolvedService = rateLimiterService
    if (!rateLimiterService) {
      try {
        options.onMissingRateLimiter?.()
      } catch {
        // Diagnostic hooks must never disrupt rate-limit decisions.
      }
      if (!failClosed) return null
      if (!unavailableResolved) {
        const missingTranslations = await resolveTranslations().catch(() => null)
        unavailableMessage = missingTranslations?.translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)
          ?? RATE_LIMIT_UNAVAILABLE_FALLBACK
        unavailableResolved = true
      }
      reportFailure(new Error('[internal] Rate limiter service missing'))
      emitStoreRateLimitTelemetry({
        outcome: 'fail_closed_503',
        policyKey,
        reason: 'missing_rate_limiter',
        markObserved: true,
      })
      return buildRateLimitUnavailableResponse(unavailableMessage)
    }

    const rawKey = typeof options.key === 'string'
      ? options.key
      : (() => {
        extractedClientIp = getClientIp(req, rateLimiterService.trustProxyDepth)
        if (typeof options.key === 'function') {
          return options.key(extractedClientIp)
        }
        return extractedClientIp ?? options.fallbackKey ?? null
      })()

    if (!rawKey) return null

    const resolvedKey = options.keyPrefix ? `${options.keyPrefix}:${rawKey}` : rawKey
    if (extractedClientIp) {
      telemetryClientKey = extractedClientIp
      telemetryClientKindHint = 'ip'
    } else if (rawKey === RATE_LIMIT_FALLBACK_KEY) {
      telemetryClientKey = resolvedKey
      telemetryClientKindHint = 'fallback'
    } else {
      telemetryClientKey = resolvedKey
    }
    const needsErrorTranslation = options.errorMessage === undefined
    const needsUnavailableTranslation = failClosed && !unavailableResolved
    const translations = needsErrorTranslation || needsUnavailableTranslation
      ? await resolveTranslations().catch(() => null)
      : null
    const errorMessage = options.errorMessage
      ?? translations?.translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK)
      ?? RATE_LIMIT_ERROR_FALLBACK
    if (needsUnavailableTranslation) {
      unavailableMessage = translations?.translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)
        ?? RATE_LIMIT_UNAVAILABLE_FALLBACK
      unavailableResolved = true
    }

    const response = await checkRateLimitInternal(
      rateLimiterService,
      config,
      resolvedKey,
      errorMessage,
      failClosed ? { failClosed: true, unavailableMessage } : undefined,
      {
        clientKey: telemetryClientKey,
        clientKindHint: telemetryClientKindHint,
      },
    )
    if (failClosed && response?.status === 503) {
      reportFailure(new Error('[internal] Rate limiter degraded'))
    }
    return response
  } catch (error) {
    try {
      options.onError?.(error)
    } catch {
      // Diagnostic hooks must never disrupt rate-limit decisions.
    }
    reportFailure(error)
    if (failClosed) {
      if (!unavailableResolved) {
        const fallbackTranslations = await resolveTranslations().catch(() => null)
        unavailableMessage = fallbackTranslations?.translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)
          ?? RATE_LIMIT_UNAVAILABLE_FALLBACK
      }
      emitStoreRateLimitTelemetry({
        outcome: 'fail_closed_503',
        policyKey,
        providerId: typeof resolvedService?.strategyLabel === 'string' ? resolvedService.strategyLabel : undefined,
        clientKey: extractedClientIp ?? telemetryClientKey,
        clientKindHint: extractedClientIp ? 'ip' : telemetryClientKindHint,
        reason: 'rate_limiter_error',
        markObserved: true,
      })
      return buildRateLimitUnavailableResponse(unavailableMessage)
    }
    return null
  }
}

type CheckRateLimitTelemetryHint = {
  clientKey?: string | null
  clientKindHint?: TelemetryRateLimitClientKindHint
}

async function checkRateLimitInternal(
  rateLimiterService: RateLimiterService,
  config: RateLimitConfig,
  key: string,
  errorMessage: string,
  options: CheckRateLimitOptions = {},
  telemetryHint?: CheckRateLimitTelemetryHint,
): Promise<NextResponse | null> {
  const result = await rateLimiterService.consume(key, config)
  const policyKey = config.keyPrefix?.trim() || 'default'
  const providerId = typeof rateLimiterService.strategyLabel === 'string'
    ? rateLimiterService.strategyLabel
    : undefined
  const clientKey = telemetryHint?.clientKey ?? key
  const clientKindHint = telemetryHint?.clientKindHint

  if (result.degraded && options.failClosed) {
    emitStoreRateLimitTelemetry({
      outcome: 'fail_closed_503',
      policyKey,
      providerId,
      clientKey,
      clientKindHint,
      reason: 'store_degraded',
      markObserved: true,
    })
    return buildRateLimitUnavailableResponse(options.unavailableMessage)
  }

  if (result.degraded && !options.failClosed) {
    emitStoreRateLimitTelemetry({
      outcome: 'fail_open_degraded',
      policyKey,
      providerId,
      clientKey,
      clientKindHint,
      reason: 'store_degraded',
      markObserved: false,
    })
  }

  if (!result.allowed) {
    const retryAfterSec = Math.ceil(result.msBeforeNext / 1000)
    emitStoreRateLimitTelemetry({
      outcome: 'limited_429',
      policyKey,
      providerId,
      clientKey,
      clientKindHint,
      retryAfterSec,
      markObserved: true,
    })
    return NextResponse.json(
      { error: errorMessage },
      {
        status: 429,
        headers: {
          'Retry-After': String(retryAfterSec),
          'X-RateLimit-Limit': String(config.points),
          'X-RateLimit-Remaining': String(result.remainingPoints),
          'X-RateLimit-Reset': String(retryAfterSec),
        },
      },
    )
  }

  return null
}

/**
 * Check rate limit for a request. Returns a 429 NextResponse if rate limited, or null if allowed.
 * Rate limit headers (X-RateLimit-*, Retry-After) are only included on 429 responses.
 *
 * With `options.failClosed`, a degraded limiter (backing store unreachable) yields a 503
 * instead of an allowed request. Without it the call behaves exactly as before and fails open.
 */
export async function checkRateLimit(
  rateLimiterService: RateLimiterService,
  config: RateLimitConfig,
  key: string,
  errorMessage: string,
  options: CheckRateLimitOptions = {},
): Promise<NextResponse | null> {
  return checkRateLimitInternal(rateLimiterService, config, key, errorMessage, options)
}

/**
 * Extract client IP from a request, respecting reverse proxy trust depth.
 *
 * @param trustProxyDepth Number of trusted reverse proxies between the client and the app.
 *   - 0 (default): Do not trust proxy-provided IP headers; return null.
 *   - 1: One trusted proxy (e.g. nginx) — the last entry in X-Forwarded-For is the client IP;
 *     X-Real-IP is accepted only as a single-proxy fallback when X-Forwarded-For is absent.
 *   - N: N trusted proxies — the Nth-from-last entry is the client IP. If the
 *     forwarded chain is shorter than N, return null rather than trusting an
 *     attacker-controlled entry.
 *
 * With depth=0, X-Forwarded-For and X-Real-IP are ignored entirely to prevent spoofing.
 */
export function getClientIp(req: Request, trustProxyDepth: number = 0): string | null {
  const forwarded = req.headers.get('x-forwarded-for')
  if (!Number.isInteger(trustProxyDepth) || trustProxyDepth <= 0) {
    return null
  }

  if (forwarded) {
    const ips = forwarded.split(',').map((ip) => ip.trim())
    const clientIndex = ips.length - trustProxyDepth
    return clientIndex >= 0 ? ips[clientIndex] || null : null
  }
  return trustProxyDepth === 1 ? req.headers.get('x-real-ip')?.trim() || null : null
}
