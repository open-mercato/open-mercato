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
const DEFAULT_DIRECT_MODE_AGGREGATE_MULTIPLIER = 10
const MAX_DIRECT_MODE_AGGREGATE_MULTIPLIER = 100
const DEFAULT_DIRECT_MODE_AGGREGATE_OVERFLOW_HEADROOM = 50
const DEFAULT_DIRECT_MODE_MAX_PENDING = 8
const MAX_DIRECT_MODE_MAX_PENDING = 64
const DEFAULT_DIRECT_MODE_MAX_IDENTIFIERS = 256
const MAX_DIRECT_MODE_MAX_IDENTIFIERS = 4096
const DIRECT_MODE_BURST_WARN_INTERVAL_MS = 60_000
const MAX_DIRECT_MODE_WARN_KEYS = 64
const MAX_DIRECT_MODE_PREFIXES = 64

type DirectModeOverflowAdmission = 'admitted' | 'rejected' | 'aborted'

interface DirectModeOverflowWaiter {
  delayMs: number
  signal?: AbortSignal
  resolve: (result: DirectModeOverflowAdmission) => void
  onQueuedAbort?: () => void
}

interface DirectModeOverflowGate {
  active: boolean
  queue: DirectModeOverflowWaiter[]
}

const directModeBurstWarnedAt = new Map<string, number>()
const directModeOverflowGates = new Map<string, DirectModeOverflowGate>()
const directModeTrackedIdentifiers = new Map<string, Map<string, number>>()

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

/** @internal Reset throttled direct-mode burst warnings and in-memory direct-mode admission state in unit tests. */
export function resetDirectModeBurstWarning(): void {
  directModeBurstWarnedAt.clear()
  for (const gate of directModeOverflowGates.values()) {
    for (const waiter of gate.queue) {
      if (waiter.onQueuedAbort) {
        waiter.signal?.removeEventListener('abort', waiter.onQueuedAbort)
      }
      waiter.resolve('aborted')
    }
    gate.queue.length = 0
    gate.active = false
  }
  directModeOverflowGates.clear()
  directModeTrackedIdentifiers.clear()
}

/** @internal Alias for resetting direct-mode admission queues, cardinality trackers, and burst warnings in tests. */
export function resetDirectModeAdmissionState(): void {
  resetDirectModeBurstWarning()
}

function resolveBoundedPositiveInt(
  override: number | undefined,
  envKey: string,
  fallback: number,
  max: number,
): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 1) {
    return Math.min(Math.floor(override), max)
  }
  const raw = process.env[envKey]
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 1) {
      return Math.min(Math.floor(parsed), max)
    }
  }
  return fallback
}

function resolveDirectModeAggregateCeiling(ipPoints: number, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 1) {
    return Math.floor(override)
  }
  const multiplier = resolveBoundedPositiveInt(
    undefined,
    'RATE_LIMIT_DIRECT_MODE_AGGREGATE_MULTIPLIER',
    DEFAULT_DIRECT_MODE_AGGREGATE_MULTIPLIER,
    MAX_DIRECT_MODE_AGGREGATE_MULTIPLIER,
  )
  return Math.max(ipPoints * multiplier, ipPoints + DEFAULT_DIRECT_MODE_AGGREGATE_OVERFLOW_HEADROOM)
}

function resolveDirectModeMaxPending(override?: number): number {
  return resolveBoundedPositiveInt(
    override,
    'RATE_LIMIT_DIRECT_MODE_MAX_PENDING',
    DEFAULT_DIRECT_MODE_MAX_PENDING,
    MAX_DIRECT_MODE_MAX_PENDING,
  )
}

function resolveDirectModeMaxIdentifiers(override?: number): number {
  return resolveBoundedPositiveInt(
    override,
    'RATE_LIMIT_DIRECT_MODE_MAX_IDENTIFIERS',
    DEFAULT_DIRECT_MODE_MAX_IDENTIFIERS,
    MAX_DIRECT_MODE_MAX_IDENTIFIERS,
  )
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

function getOrCreateOverflowGate(prefixKey: string): DirectModeOverflowGate {
  const existing = directModeOverflowGates.get(prefixKey)
  if (existing) return existing
  if (directModeOverflowGates.size >= MAX_DIRECT_MODE_PREFIXES) {
    for (const [key, candidate] of directModeOverflowGates) {
      if (!candidate.active && candidate.queue.length === 0) {
        directModeOverflowGates.delete(key)
        break
      }
    }
  }
  const gate: DirectModeOverflowGate = { active: false, queue: [] }
  directModeOverflowGates.set(prefixKey, gate)
  return gate
}

function pumpDirectModeOverflowGate(prefixKey: string, gate: DirectModeOverflowGate): void {
  const next = gate.queue.shift()
  if (!next) {
    gate.active = false
    if (directModeOverflowGates.get(prefixKey) === gate) {
      directModeOverflowGates.delete(prefixKey)
    }
    return
  }
  if (next.onQueuedAbort) {
    next.signal?.removeEventListener('abort', next.onQueuedAbort)
    next.onQueuedAbort = undefined
  }
  if (next.signal?.aborted) {
    next.resolve('aborted')
    pumpDirectModeOverflowGate(prefixKey, gate)
    return
  }
  void waitWithAbort(next.delayMs, next.signal).then(() => {
    next.resolve(next.signal?.aborted ? 'aborted' : 'admitted')
    pumpDirectModeOverflowGate(prefixKey, gate)
  })
}

/**
 * Serialize direct-mode overflow traffic per endpoint prefix with a hard pending-queue cap.
 * Prevents concurrent anonymous requests with distinct identifiers from sleeping in parallel
 * and stampeding downstream DB/password-hashing queues.
 */
async function acquireDirectModeOverflowSlot(
  prefixKey: string,
  delayMs: number,
  signal: AbortSignal | undefined,
  maxPending: number,
): Promise<DirectModeOverflowAdmission> {
  if (signal?.aborted) return 'aborted'
  const gate = getOrCreateOverflowGate(prefixKey)
  const inFlight = (gate.active ? 1 : 0) + gate.queue.length
  if (inFlight >= maxPending) {
    return 'rejected'
  }
  if (!gate.active) {
    gate.active = true
    try {
      await waitWithAbort(delayMs, signal)
      return signal?.aborted ? 'aborted' : 'admitted'
    } finally {
      pumpDirectModeOverflowGate(prefixKey, gate)
    }
  }
  return new Promise<DirectModeOverflowAdmission>((resolve) => {
    const waiter: DirectModeOverflowWaiter = { delayMs, signal, resolve }
    if (signal) {
      const onQueuedAbort = () => {
        const idx = gate.queue.indexOf(waiter)
        if (idx !== -1) {
          gate.queue.splice(idx, 1)
          waiter.onQueuedAbort = undefined
          resolve('aborted')
        }
      }
      waiter.onQueuedAbort = onQueuedAbort
      signal.addEventListener('abort', onQueuedAbort, { once: true })
    }
    gate.queue.push(waiter)
  })
}

/**
 * Enforce an explicit per-prefix cardinality cap on distinct direct-mode identifiers before
 * allocating per-identifier buckets in the rate-limiter store.
 */
function reserveDirectModeIdentifier(
  prefixKey: string,
  identifierHash: string,
  ttlMs: number,
  maxIdentifiers: number,
): boolean {
  const now = Date.now()
  let entries = directModeTrackedIdentifiers.get(prefixKey)
  if (!entries) {
    if (directModeTrackedIdentifiers.size >= MAX_DIRECT_MODE_PREFIXES) {
      const oldestPrefix = directModeTrackedIdentifiers.keys().next().value
      if (oldestPrefix !== undefined) directModeTrackedIdentifiers.delete(oldestPrefix)
    }
    entries = new Map<string, number>()
    directModeTrackedIdentifiers.set(prefixKey, entries)
  }

  const existingExpiry = entries.get(identifierHash)
  if (existingExpiry !== undefined) {
    if (existingExpiry > now) {
      entries.delete(identifierHash)
      entries.set(identifierHash, now + ttlMs)
      return true
    }
    entries.delete(identifierHash)
  }

  if (entries.size >= maxIdentifiers) {
    for (const [key, expiresAt] of entries) {
      if (expiresAt <= now) {
        entries.delete(key)
      }
    }
    if (entries.size >= maxIdentifiers) {
      return false
    }
  }

  entries.set(identifierHash, now + ttlMs)
  return true
}

function createDirectModeLimitResponse(
  errorMessage: string,
  limit: number,
  retryAfterSeconds: number,
): NextResponse {
  const retryAfter = Math.max(1, Math.ceil(retryAfterSeconds))
  const resetEpochSeconds = Math.ceil(Date.now() / 1000) + retryAfter
  return NextResponse.json(
    { error: errorMessage },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfter),
        'X-RateLimit-Limit': String(limit),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(resetEpochSeconds),
      },
    },
  )
}

function warnDirectModeBurstThrottled(
  keyPrefix: string,
  limit: number,
  consumedPoints: number,
  delayMs: number,
  reason: 'slowdown' | 'aggregate_ceiling_exceeded' | 'overflow_queue_full' | 'identifier_cardinality_exceeded' = 'slowdown',
): void {
  const now = Date.now()
  const throttleKey = `${keyPrefix}:${reason}`
  const lastWarned = directModeBurstWarnedAt.get(throttleKey)
  if (lastWarned !== undefined && now - lastWarned < DIRECT_MODE_BURST_WARN_INTERVAL_MS) {
    return
  }
  if (!directModeBurstWarnedAt.has(throttleKey) && directModeBurstWarnedAt.size >= MAX_DIRECT_MODE_WARN_KEYS) {
    const oldestKey = directModeBurstWarnedAt.keys().next().value
    if (oldestKey !== undefined) directModeBurstWarnedAt.delete(oldestKey)
  }
  directModeBurstWarnedAt.set(throttleKey, now)
  try {
    logger.warn(
      'Direct-mode auth rate-limit threshold exceeded across distinct identifiers; applying bounded admission control. Set RATE_LIMIT_TRUST_PROXY_DEPTH to your trusted reverse-proxy hop count if deployed behind a proxy.',
      {
        code: 'auth.rate_limit_direct_mode_burst',
        keyPrefix,
        limit,
        consumedPoints,
        delayMs,
        reason,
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
  /**
   * Optional hard aggregate ceiling (points per `ipConfig.duration`) for anonymous direct-mode traffic
   * before rejecting with HTTP 429 prior to identifier bucket allocation or downstream auth work.
   * Defaults to `max(ipConfig.points * RATE_LIMIT_DIRECT_MODE_AGGREGATE_MULTIPLIER, ipConfig.points + 50)`.
   */
  directModeAggregateMaxPoints?: number
  /**
   * Optional maximum concurrent/queued overflow requests per endpoint prefix in direct-mode slowdown.
   * Overrides `RATE_LIMIT_DIRECT_MODE_MAX_PENDING` (default 8, max 64). Excess concurrent overflow
   * requests fail fast with HTTP 429 before allocating identifier buckets or touching DB/bcrypt.
   */
  directModeMaxPending?: number
  /**
   * Optional maximum distinct hashed identifiers tracked per endpoint prefix per window in direct mode.
   * Overrides `RATE_LIMIT_DIRECT_MODE_MAX_IDENTIFIERS` (default 256, max 4096). Excess unseen identifiers
   * fail fast with HTTP 429 before allocating new buckets in the rate-limiter store.
   */
  directModeMaxIdentifiers?: number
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
    if (useDirectModeSlowdown && compoundConfig && compoundKey && emailHash) {
      // Short-circuit already-aborted requests before allocating any buckets or
      // proceeding to downstream DB/password-hashing work.
      if (options.req.signal?.aborted) {
        return { error: new NextResponse(null, { status: 408 }), compoundKey: null }
      }

      const prefixKey = ipConfig.keyPrefix?.trim() || 'default'

      // 1. Bounded shared aggregate admission BEFORE allocating per-identifier buckets or
      // running DB/password-hashing work. Prevents unbounded cross-identifier floods from
      // exhausting shared hashing queues or memory while giving legitimate users generous
      // headroom above `ipConfig.points` (#14949).
      const aggregateCeiling = resolveDirectModeAggregateCeiling(ipConfig.points, options.directModeAggregateMaxPoints)
      const aggregateCeilingConfig: RateLimitConfig = {
        ...ipConfig,
        points: aggregateCeiling,
        keyPrefix: `${prefixKey}:direct-agg`,
      }
      const aggregateError = await checkRateLimit(
        rateLimiterService,
        aggregateCeilingConfig,
        clientKey,
        errorMessage,
        ...enforcementOptions,
      )
      if (failClosed && aggregateError?.status === 503) return reportRateLimitOutage(aggregateError)
      if (aggregateError) {
        warnDirectModeBurstThrottled(prefixKey, aggregateCeiling, aggregateCeiling + 1, 0, 'aggregate_ceiling_exceeded')
        return { error: aggregateError, compoundKey: null }
      }

      // 2. Cross-account burst monitor + serialized, bounded-queue overflow pacing.
      // Overflow requests are serialized (never parallel independent timers) and capped at
      // `maxPending` in-flight waiters so concurrent sprays fail fast with 429 before
      // allocating identifier buckets or saturating downstream password hashing.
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
                  policyKey: prefixKey,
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
              prefixKey,
              ipConfig.points,
              fallbackResult.consumedPoints,
              delayMs,
              'slowdown',
            )
            const maxPending = resolveDirectModeMaxPending(options.directModeMaxPending)
            const admission = await acquireDirectModeOverflowSlot(prefixKey, delayMs, options.req.signal, maxPending)
            if (admission === 'aborted') {
              return { error: new NextResponse(null, { status: 408 }), compoundKey: null }
            }
            if (admission === 'rejected') {
              warnDirectModeBurstThrottled(prefixKey, maxPending, maxPending + 1, delayMs, 'overflow_queue_full')
              return {
                error: createDirectModeLimitResponse(
                  errorMessage,
                  maxPending,
                  Math.max(1, Math.ceil((Math.max(delayMs, DEFAULT_DIRECT_MODE_SLOWDOWN_MS) * maxPending) / 1000)),
                ),
                compoundKey: null,
              }
            }
          }
        }
      } else if (failClosed) {
        return reportRateLimitOutage(rateLimitUnavailableResponse(unavailableMessage))
      }

      // 3. Bounded distinct-identifier cardinality guard BEFORE allocating per-identifier
      // buckets in the rate-limiter store (memory or Redis).
      const maxIdentifiers = resolveDirectModeMaxIdentifiers(options.directModeMaxIdentifiers)
      const identifierTtlMs = Math.max(
        ipConfig.duration,
        compoundConfig.duration,
        accountConfig?.duration ?? 0,
        1,
      ) * 1000
      if (!reserveDirectModeIdentifier(prefixKey, emailHash, identifierTtlMs, maxIdentifiers)) {
        warnDirectModeBurstThrottled(prefixKey, maxIdentifiers, maxIdentifiers + 1, 0, 'identifier_cardinality_exceeded')
        return {
          error: createDirectModeLimitResponse(
            errorMessage,
            maxIdentifiers,
            Math.max(1, Math.ceil(ipConfig.duration)),
          ),
          compoundKey: null,
        }
      }

      // 4. Per-identifier pre-auth limits (now guaranteed bounded in aggregate rate,
      // overflow concurrency, and distinct identifier cardinality).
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
