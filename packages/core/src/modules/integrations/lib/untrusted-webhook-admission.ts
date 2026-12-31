import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { readRateLimitEnabled } from '@open-mercato/shared/lib/ratelimit/config'
import {
  getClientIp,
  RATE_LIMIT_ERROR_FALLBACK,
  resolveRateLimiterService,
  shouldBypassRateLimitInTestMode,
  type RateLimiterContainer,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimitConfig, RateLimitResult } from '@open-mercato/shared/lib/ratelimit/types'
import { getTelemetryRuntime, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const DEFAULT_MAX_CONCURRENT_PER_SCOPE = 8
const DEFAULT_MAX_CONCURRENT_UNDER_PRESSURE = 2
const DEFAULT_MAX_CONCURRENT_TOTAL = 32
const CONCURRENCY_RETRY_AFTER_MS = 1000
const MAX_NEGATIVE_FINGERPRINTS = 4096
const MAX_EXHAUSTED_SCOPES = 1024
const MAX_TRACKED_REFERENCES = 4096
const NOOP = () => {}

/**
 * Transport and proxy headers excluded from verification fingerprints so an
 * unauthenticated caller cannot evade negative caching by rotating spoofed
 * forwarding or tracing headers while keeping all signature/auth headers intact.
 */
const IGNORED_FINGERPRINT_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'connection',
  'content-length',
  'date',
  'forwarded',
  'host',
  'keep-alive',
  'pragma',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'traceparent',
  'tracestate',
  'true-client-ip',
  'user-agent',
  'via',
  'x-amzn-trace-id',
  'x-client-ip',
  'x-correlation-id',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto',
  'x-real-ip',
  'x-request-id',
])

export type UntrustedAdmissionScope = {
  namespace: string
  scopeKey: string
  /**
   * Optional coarser concurrency group key (for example `providerKey` when
   * `scopeKey` is per-reference). Keeps in-flight DB/verification work
   * bounded across all references for the same provider while per-reference
   * rate limits and under-pressure caps stay isolated by `scopeKey`.
   */
  concurrencyKey?: string
  unverifiedConfig: RateLimitConfig
  admissionConfig: RateLimitConfig
  telemetryModule: string
  telemetryCode: string
  maxConcurrentPerScope?: number
  maxConcurrentPerGroup?: number
  maxConcurrentUnderPressure?: number
  /**
   * Optional cap on combined in-flight requests across all exhausted scopes
   * sharing `concurrencyKey`, keeping remaining group slots reserved for
   * non-exhausted (genuine) references.
   */
  maxConcurrentUnderPressurePerGroup?: number
  maxConcurrentTotal?: number
  /**
   * Optional in-process strike threshold before promoting a per-reference
   * scope into the backing rate limiter. Prevents one-shot invented references
   * from creating unbounded rate-limiter keys while tracking repeated probes
   * symmetrically regardless of whether a DB record exists.
   */
  promoteAfterFailures?: number
  /**
   * Optional shared unverified scope (for example a provider-level
   * unknown-reference bucket) checked only for replayed negative fingerprints
   * before DB lookup, never for novel-request admission, so floods of
   * invented references cannot starve genuine callbacks.
   */
  sharedNegativeScope?: UntrustedAdmissionScope
}

export type UntrustedAdmissionResult =
  | {
      allowed: true
      untrusted: boolean
      consumedAdmissionToken: boolean
      release: () => void
    }
  | {
      allowed: false
      response: NextResponse
    }

type NegativeFingerprintEntry = {
  expiresAt: number
}

type TrackedReferenceEntry = {
  count: number
  expiresAt: number
}

type AdmissionState = {
  totalInFlight: number
  inFlightByScope: Map<string, number>
  inFlightByGroup: Map<string, number>
  inFlightUnderPressureByGroup: Map<string, number>
  unverifiedExhaustedUntil: Map<string, number>
  negativeFingerprints: Map<string, NegativeFingerprintEntry>
  recentReferenceFailures: Map<string, TrackedReferenceEntry>
}

const ADMISSION_STATE_SYMBOL = Symbol.for('@open-mercato/core/untrusted-webhook-admission-state')

function getStateByLimiter(): WeakMap<object, AdmissionState> {
  const globals = globalThis as Record<symbol, WeakMap<object, AdmissionState> | undefined>
  let map = globals[ADMISSION_STATE_SYMBOL]
  if (!map) {
    map = new WeakMap<object, AdmissionState>()
    globals[ADMISSION_STATE_SYMBOL] = map
  }
  return map
}

function getAdmissionState(limiter: object): AdmissionState {
  const stateByLimiter = getStateByLimiter()
  let state = stateByLimiter.get(limiter)
  if (!state) {
    state = {
      totalInFlight: 0,
      inFlightByScope: new Map(),
      inFlightByGroup: new Map(),
      inFlightUnderPressureByGroup: new Map(),
      unverifiedExhaustedUntil: new Map(),
      negativeFingerprints: new Map(),
      recentReferenceFailures: new Map(),
    }
    stateByLimiter.set(limiter, state)
  } else {
    if (!state.inFlightByGroup) state.inFlightByGroup = new Map()
    if (!state.inFlightUnderPressureByGroup) state.inFlightUnderPressureByGroup = new Map()
    if (!state.recentReferenceFailures) state.recentReferenceFailures = new Map()
  }
  return state
}

function reportAdmissionError(error: unknown, scope: UntrustedAdmissionScope): void {
  const attrs = { module: scope.telemetryModule, code: scope.telemetryCode }
  try {
    if (typeof reportTelemetryError === 'function') {
      reportTelemetryError(error, attrs)
    } else if (typeof getTelemetryRuntime === 'function') {
      getTelemetryRuntime()?.reportError(error, attrs)
    }
  } catch {
    // Telemetry failures must never disrupt fail-open admission decisions.
  }
}

function buildRateLimitResponse(
  limitPoints: number,
  remainingPoints: number,
  msBeforeNext: number,
): NextResponse {
  const retryAfterSec = Math.max(1, Math.ceil(Math.max(msBeforeNext, 1000) / 1000))
  return NextResponse.json(
    { error: RATE_LIMIT_ERROR_FALLBACK },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfterSec),
        'X-RateLimit-Limit': String(limitPoints),
        'X-RateLimit-Remaining': String(Math.max(0, remainingPoints)),
        'X-RateLimit-Reset': String(retryAfterSec),
      },
    },
  )
}

function pruneExpiredMapEntries<T extends { expiresAt: number }>(
  map: Map<string, T>,
  now: number,
  maxSize: number,
): void {
  if (map.size < maxSize) return
  for (const [key, entry] of map) {
    if (entry.expiresAt <= now) map.delete(key)
    if (map.size < maxSize) return
  }
  while (map.size >= maxSize) {
    const oldestKey = map.keys().next().value
    if (oldestKey === undefined) break
    map.delete(oldestKey)
  }
}

function pruneExpiredTimestamps(map: Map<string, number>, now: number, maxSize: number): void {
  if (map.size < maxSize) return
  for (const [key, expiresAt] of map) {
    if (expiresAt <= now) map.delete(key)
    if (map.size < maxSize) return
  }
  while (map.size >= maxSize) {
    const oldestKey = map.keys().next().value
    if (oldestKey === undefined) break
    map.delete(oldestKey)
  }
}

function fullScopeId(scope: UntrustedAdmissionScope): string {
  return `${scope.namespace}:${scope.scopeKey}`
}

function recordNegativeFingerprint(
  state: AdmissionState,
  scopeId: string,
  fingerprint: string | null | undefined,
  ttlMs: number,
  now: number,
): void {
  if (!fingerprint) return
  const key = `${scopeId}:${fingerprint}`
  if (state.negativeFingerprints.has(key)) {
    state.negativeFingerprints.delete(key)
  } else {
    pruneExpiredMapEntries(state.negativeFingerprints, now, MAX_NEGATIVE_FINGERPRINTS)
  }
  state.negativeFingerprints.set(key, { expiresAt: now + Math.max(1000, ttlMs) })
}

function hasActiveNegativeFingerprint(
  state: AdmissionState,
  scopeId: string,
  fingerprint: string | null | undefined,
  now: number,
): boolean {
  if (!fingerprint) return false
  const key = `${scopeId}:${fingerprint}`
  const entry = state.negativeFingerprints.get(key)
  if (!entry) return false
  if (entry.expiresAt <= now) {
    state.negativeFingerprints.delete(key)
    return false
  }
  return true
}

function markUnverifiedExhausted(
  state: AdmissionState,
  scopeId: string,
  durationMs: number,
  now: number,
): void {
  pruneExpiredTimestamps(state.unverifiedExhaustedUntil, now, MAX_EXHAUSTED_SCOPES)
  state.unverifiedExhaustedUntil.set(scopeId, now + Math.max(1000, durationMs))
}

async function isUnverifiedExhausted(
  rateLimiterService: {
    get?: (key: string, config: RateLimitConfig) => Promise<RateLimitResult | null>
  },
  state: AdmissionState,
  scopeId: string,
  scope: UntrustedAdmissionScope,
  now: number,
  skipRemoteGet = false,
): Promise<boolean> {
  const localUntil = state.unverifiedExhaustedUntil.get(scopeId)
  if (localUntil !== undefined) {
    if (localUntil > now) return true
    state.unverifiedExhaustedUntil.delete(scopeId)
  }

  if (skipRemoteGet || typeof rateLimiterService.get !== 'function') return false
  try {
    const existing = await rateLimiterService.get(scope.scopeKey, scope.unverifiedConfig)
    if (existing && (!existing.allowed || existing.remainingPoints <= 0) && existing.msBeforeNext > 0) {
      markUnverifiedExhausted(state, scopeId, existing.msBeforeNext, now)
      return true
    }
  } catch (error) {
    reportAdmissionError(error, scope)
  }
  return false
}

export function buildWebhookVerificationFingerprint(
  providerKey: string,
  rawBody: string | Buffer,
  headers: Record<string, string>,
): string {
  const hash = createHash('sha256')
  hash.update(providerKey)
  hash.update('\0')
  hash.update(rawBody)
  hash.update('\0')
  const entries = Object.entries(headers)
    .map(([key, value]) => [key.toLowerCase(), value] as const)
    .filter(([key]) => !IGNORED_FINGERPRINT_HEADERS.has(key))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  for (const [key, value] of entries) {
    hash.update(key)
    hash.update(':')
    hash.update(value)
    hash.update('\n')
  }
  return hash.digest('hex')
}

export function buildPublicRequestFingerprint(route: string, parts: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([route, ...parts]))
    .digest('hex')
}

export function buildWebhookReferenceKey(
  providerKey: string,
  parts: ReadonlyArray<string | null | undefined>,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([providerKey, ...parts.map((part) => part ?? null)]))
    .digest('hex')
    .slice(0, 32)
  return `${providerKey}:ref:${digest}`
}

/**
 * Bounded pre-verification admission and concurrency gate for unauthenticated
 * webhook and public-redirect requests when no trusted client IP is available
 * (`getClientIp()` returns `null`, e.g. default `RATE_LIMIT_TRUST_PROXY_DEPTH=0`).
 *
 * Runs BEFORE candidate DB lookups, credential resolution, and signature
 * verification:
 * 1. When the scope's unverified failure bucket is exhausted, immediately
 *    short-circuits replayed invalid fingerprints without touching DB,
 *    credentials, signature verification, or the under-pressure admission budget.
 * 2. Enforces bounded per-scope and global in-flight concurrency (tightened
 *    while the unverified bucket is exhausted).
 * 3. While the unverified bucket is exhausted, enforces a bounded pre-DB
 *    admission rate limit on novel requests; callbacks that pass signature
 *    verification refund their admission token via `rewardUntrustedAdmission`
 *    so legitimate traffic retains capacity.
 */
export async function acquireUntrustedAdmission(
  container: RateLimiterContainer,
  req: Request,
  scope: UntrustedAdmissionScope,
  fingerprint?: string | null,
): Promise<UntrustedAdmissionResult> {
  if (shouldBypassRateLimitInTestMode(req) || !readRateLimitEnabled()) {
    return { allowed: true, untrusted: false, consumedAdmissionToken: false, release: NOOP }
  }
  const rateLimiterService = resolveRateLimiterService({ container })
  if (!rateLimiterService) {
    return { allowed: true, untrusted: false, consumedAdmissionToken: false, release: NOOP }
  }
  const clientIp = getClientIp(req, rateLimiterService.trustProxyDepth)
  if (clientIp) {
    return { allowed: true, untrusted: false, consumedAdmissionToken: false, release: NOOP }
  }

  const state = getAdmissionState(rateLimiterService)
  const scopeId = fullScopeId(scope)
  const rawGroupId = scope.concurrencyKey ? `${scope.namespace}:${scope.concurrencyKey}` : null
  const groupId = rawGroupId && rawGroupId !== scopeId ? rawGroupId : null
  const now = Date.now()
  const sharedScope = scope.sharedNegativeScope
  const sharedScopeId = sharedScope ? fullScopeId(sharedScope) : null
  const sharedExhaustedLocally = sharedScopeId !== null
    && (state.unverifiedExhaustedUntil.get(sharedScopeId) ?? 0) > now
  const trackedRef = state.recentReferenceFailures.get(scopeId)
  const hasTrackedFailure = trackedRef !== undefined && trackedRef.expiresAt > now
  if (trackedRef && !hasTrackedFailure) {
    state.recentReferenceFailures.delete(scopeId)
  }
  const skipRemoteGet = Boolean(scope.promoteAfterFailures && scope.promoteAfterFailures > 1)
    && !hasTrackedFailure
    && !sharedExhaustedLocally
  let exhausted = await isUnverifiedExhausted(rateLimiterService, state, scopeId, scope, now, skipRemoteGet)

  if (exhausted && hasActiveNegativeFingerprint(state, scopeId, fingerprint, now)) {
    const throttled = await chargeUnverifiedFailure(container, req, scope, fingerprint)
    if (throttled) {
      return { allowed: false, response: throttled }
    }
    exhausted = false
  }

  if (sharedScope && sharedScopeId && fingerprint) {
    if (
      sharedScopeId !== scopeId
      && hasActiveNegativeFingerprint(state, sharedScopeId, fingerprint, now)
      && await isUnverifiedExhausted(rateLimiterService, state, sharedScopeId, sharedScope, now)
    ) {
      const throttled = await chargeUnverifiedFailure(container, req, sharedScope, fingerprint)
      if (throttled) {
        return { allowed: false, response: throttled }
      }
    }
  }

  const maxPerScope = exhausted
    ? (scope.maxConcurrentUnderPressure ?? DEFAULT_MAX_CONCURRENT_UNDER_PRESSURE)
    : (scope.maxConcurrentPerScope ?? DEFAULT_MAX_CONCURRENT_PER_SCOPE)
  const maxPerGroup = scope.maxConcurrentPerGroup
    ?? scope.maxConcurrentPerScope
    ?? DEFAULT_MAX_CONCURRENT_PER_SCOPE
  const maxUnderPressurePerGroup = scope.maxConcurrentUnderPressurePerGroup
    ?? DEFAULT_MAX_CONCURRENT_UNDER_PRESSURE
  const maxTotal = scope.maxConcurrentTotal ?? DEFAULT_MAX_CONCURRENT_TOTAL
  const currentScopeInFlight = state.inFlightByScope.get(scopeId) ?? 0
  const currentGroupInFlight = groupId ? (state.inFlightByGroup.get(groupId) ?? 0) : 0
  const currentGroupUnderPressure = exhausted && groupId
    ? (state.inFlightUnderPressureByGroup.get(groupId) ?? 0)
    : 0

  if (
    currentScopeInFlight >= maxPerScope
    || (exhausted && groupId !== null && currentGroupUnderPressure >= maxUnderPressurePerGroup)
    || (groupId !== null && currentGroupInFlight >= maxPerGroup)
    || state.totalInFlight >= maxTotal
  ) {
    const limit = currentScopeInFlight >= maxPerScope
      ? maxPerScope
      : (exhausted && groupId !== null && currentGroupUnderPressure >= maxUnderPressurePerGroup
        ? maxUnderPressurePerGroup
        : (groupId !== null && currentGroupInFlight >= maxPerGroup ? maxPerGroup : maxTotal))
    return {
      allowed: false,
      response: buildRateLimitResponse(limit, 0, CONCURRENCY_RETRY_AFTER_MS),
    }
  }

  const trackedUnderPressureGroup = exhausted && groupId !== null
  state.totalInFlight += 1
  state.inFlightByScope.set(scopeId, currentScopeInFlight + 1)
  if (groupId !== null) {
    state.inFlightByGroup.set(groupId, currentGroupInFlight + 1)
  }
  if (trackedUnderPressureGroup) {
    state.inFlightUnderPressureByGroup.set(groupId, currentGroupUnderPressure + 1)
  }
  let released = false
  const release = () => {
    if (released) return
    released = true
    state.totalInFlight = Math.max(0, state.totalInFlight - 1)
    const remaining = (state.inFlightByScope.get(scopeId) ?? 1) - 1
    if (remaining <= 0) state.inFlightByScope.delete(scopeId)
    else state.inFlightByScope.set(scopeId, remaining)
    if (groupId !== null) {
      const remainingGroup = (state.inFlightByGroup.get(groupId) ?? 1) - 1
      if (remainingGroup <= 0) state.inFlightByGroup.delete(groupId)
      else state.inFlightByGroup.set(groupId, remainingGroup)
    }
    if (trackedUnderPressureGroup) {
      const remainingUnderPressure = (state.inFlightUnderPressureByGroup.get(groupId) ?? 1) - 1
      if (remainingUnderPressure <= 0) state.inFlightUnderPressureByGroup.delete(groupId)
      else state.inFlightUnderPressureByGroup.set(groupId, remainingUnderPressure)
    }
  }

  if (exhausted) {
    try {
      const admissionResult = await rateLimiterService.consume(scope.scopeKey, scope.admissionConfig)
      if (!admissionResult.allowed) {
        release()
        return {
          allowed: false,
          response: buildRateLimitResponse(
            scope.admissionConfig.points,
            admissionResult.remainingPoints,
            admissionResult.msBeforeNext || scope.admissionConfig.duration * 1000,
          ),
        }
      }
      return { allowed: true, untrusted: true, consumedAdmissionToken: true, release }
    } catch (error) {
      reportAdmissionError(error, scope)
      return { allowed: true, untrusted: true, consumedAdmissionToken: false, release }
    }
  }

  return { allowed: true, untrusted: true, consumedAdmissionToken: false, release }
}

/**
 * Refunds an under-pressure pre-DB admission token once a request proves
 * cryptographic validity, so legitimate callbacks retain verification capacity
 * even while an unverified flood is active.
 */
export async function rewardUntrustedAdmission(
  container: RateLimiterContainer,
  scope: UntrustedAdmissionScope,
  admission: Extract<UntrustedAdmissionResult, { allowed: true }>,
): Promise<void> {
  if (!admission.untrusted || !admission.consumedAdmissionToken) return
  const rateLimiterService = resolveRateLimiterService({ container })
  if (!rateLimiterService || typeof rateLimiterService.reward !== 'function') return
  try {
    await rateLimiterService.reward(scope.scopeKey, 1, scope.admissionConfig)
  } catch (error) {
    reportAdmissionError(error, scope)
  }
}

/**
 * Charges the unverified failure bucket when no trusted client IP is available,
 * records the failed request fingerprint for pre-DB short-circuiting under
 * exhaustion, and activates under-pressure admission once the bucket has no
 * remaining points.
 */
export async function chargeUnverifiedFailure(
  container: RateLimiterContainer,
  req: Request,
  scope: UntrustedAdmissionScope,
  fingerprint?: string | null,
): Promise<NextResponse | null> {
  if (shouldBypassRateLimitInTestMode(req) || !readRateLimitEnabled()) return null
  const rateLimiterService = resolveRateLimiterService({ container })
  if (!rateLimiterService) return null
  const clientIp = getClientIp(req, rateLimiterService.trustProxyDepth)
  if (clientIp) return null

  const state = getAdmissionState(rateLimiterService)
  const scopeId = fullScopeId(scope)
  const now = Date.now()
  const windowMs = scope.unverifiedConfig.duration * 1000
  let pointsToConsume = 1

  const localExhausted = (state.unverifiedExhaustedUntil.get(scopeId) ?? 0) > now
  if (!localExhausted && scope.promoteAfterFailures && scope.promoteAfterFailures > 1) {
    const threshold = Math.min(Math.floor(scope.promoteAfterFailures), Math.max(1, scope.unverifiedConfig.points))
    const existing = state.recentReferenceFailures.get(scopeId)
    const activeExisting = existing && existing.expiresAt > now ? existing : null
    const nextCount = (activeExisting?.count ?? 0) + 1
    if (state.recentReferenceFailures.has(scopeId)) {
      state.recentReferenceFailures.delete(scopeId)
    } else {
      pruneExpiredMapEntries(state.recentReferenceFailures, now, MAX_TRACKED_REFERENCES)
    }
    state.recentReferenceFailures.set(scopeId, {
      count: nextCount,
      expiresAt: activeExisting ? activeExisting.expiresAt : now + Math.max(1000, windowMs),
    })
    if (nextCount < threshold) {
      return null
    }
    if (nextCount === threshold) {
      pointsToConsume = threshold
    }
  }

  recordNegativeFingerprint(state, scopeId, fingerprint, windowMs, now)

  try {
    let result: RateLimitResult | null = null
    for (let i = 0; i < pointsToConsume; i += 1) {
      result = await rateLimiterService.consume(scope.scopeKey, scope.unverifiedConfig)
      if (!result.allowed) break
    }
    if (!result) return null
    if (!result.allowed) {
      markUnverifiedExhausted(state, scopeId, result.msBeforeNext || windowMs, now)
      return buildRateLimitResponse(
        scope.unverifiedConfig.points,
        result.remainingPoints,
        result.msBeforeNext || windowMs,
      )
    }
    if (result.remainingPoints <= 0) {
      markUnverifiedExhausted(state, scopeId, result.msBeforeNext || windowMs, now)
    } else {
      state.unverifiedExhaustedUntil.delete(scopeId)
    }
    return null
  } catch (error) {
    reportAdmissionError(error, scope)
    return null
  }
}

/** Test-only helper to clear in-process admission state for a limiter instance. */
export function resetUntrustedAdmissionState(limiter: object | null | undefined): void {
  if (!limiter) return
  getStateByLimiter().delete(limiter)
}
