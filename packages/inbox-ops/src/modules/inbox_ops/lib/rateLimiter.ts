import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CacheStrategy } from '@open-mercato/cache'

interface RateLimitConfig {
  maxPerMinute: number
  maxPerHour: number
  maxPerDay: number
}

const DEFAULT_CONFIG: RateLimitConfig = {
  maxPerMinute: 10,
  maxPerHour: 100,
  maxPerDay: 1000,
}

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export type RateLimitResult = { allowed: boolean; retryAfterSeconds?: number }

// Process-local fallback used when the shared cache is unavailable or errors.
// Keeping a bounded map here means the limiter fails CLOSED instead of open:
// throttling still applies (per process) even if Redis/SQLite is down. The map
// is pruned opportunistically so it cannot grow without bound.
const fallbackBuckets = new Map<string, number[]>()
const FALLBACK_MAX_KEYS = 10000
let nextFallbackPruneAt = 0

function pruneFallbackBuckets(now: number): void {
  if (now < nextFallbackPruneAt) return
  nextFallbackPruneAt = now + MINUTE_MS
  const cutoffDay = now - DAY_MS
  for (const [key, timestamps] of fallbackBuckets) {
    if (!timestamps.some((timestamp) => timestamp > cutoffDay)) {
      fallbackBuckets.delete(key)
    }
  }
}

function evaluate(
  timestamps: number[],
  now: number,
  config: RateLimitConfig,
): { result: RateLimitResult; nextTimestamps: number[] } {
  const cutoffDay = now - DAY_MS
  const recentTimestamps = timestamps.filter((timestamp) => timestamp > cutoffDay)

  const countPerMinute = recentTimestamps.filter((timestamp) => timestamp > now - MINUTE_MS).length
  if (countPerMinute >= config.maxPerMinute) {
    const oldestInWindow = recentTimestamps.find((timestamp) => timestamp > now - MINUTE_MS)
    const retryAfter = oldestInWindow ? Math.ceil((oldestInWindow + MINUTE_MS - now) / 1000) : 60
    return { result: { allowed: false, retryAfterSeconds: retryAfter }, nextTimestamps: recentTimestamps }
  }

  const countPerHour = recentTimestamps.filter((timestamp) => timestamp > now - HOUR_MS).length
  if (countPerHour >= config.maxPerHour) {
    const oldestInWindow = recentTimestamps.find((timestamp) => timestamp > now - HOUR_MS)
    const retryAfter = oldestInWindow ? Math.ceil((oldestInWindow + HOUR_MS - now) / 1000) : 3600
    return { result: { allowed: false, retryAfterSeconds: retryAfter }, nextTimestamps: recentTimestamps }
  }

  if (recentTimestamps.length >= config.maxPerDay) {
    const oldestInWindow = recentTimestamps[0]
    const retryAfter = oldestInWindow ? Math.ceil((oldestInWindow + DAY_MS - now) / 1000) : 86400
    return { result: { allowed: false, retryAfterSeconds: retryAfter }, nextTimestamps: recentTimestamps }
  }

  recentTimestamps.push(now)
  return { result: { allowed: true }, nextTimestamps: recentTimestamps }
}

function checkFallback(key: string, now: number, config: RateLimitConfig): RateLimitResult {
  const cacheKey = `inbox_ops:rate_limit:${key}`
  if (!fallbackBuckets.has(cacheKey) && fallbackBuckets.size >= FALLBACK_MAX_KEYS) {
    pruneFallbackBuckets(now)
    if (fallbackBuckets.size >= FALLBACK_MAX_KEYS) {
      return { allowed: false, retryAfterSeconds: Math.ceil((nextFallbackPruneAt - now) / 1000) }
    }
  }
  const existing = fallbackBuckets.get(cacheKey) ?? []
  const { result, nextTimestamps } = evaluate(existing, now, config)
  fallbackBuckets.set(cacheKey, nextTimestamps)
  return result
}

const pending = new Map<string, Promise<RateLimitResult>>()

export async function checkRateLimit(
  cache: CacheStrategy | null,
  key: string,
  tenantId?: string,
  config: RateLimitConfig = DEFAULT_CONFIG,
  limiter?: RateLimiterService | null,
): Promise<RateLimitResult> {
  if (limiter?.consume) {
    try {
      for (const [duration, points] of [[60, config.maxPerMinute], [3600, config.maxPerHour], [86400, config.maxPerDay]]) {
        const decision = await limiter.consume(key, { keyPrefix: `inbox_ops_${duration}`, points, duration })
        if (decision.degraded) return checkFallback(key, Date.now(), config)
        if (!decision.allowed) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(decision.msBeforeNext / 1000)) }
        if (!decision.consumedPoints) return checkFallback(key, Date.now(), config)
      }
      return { allowed: true }
    } catch (error) {
      reportTelemetryError(error, { module: 'inbox_ops', code: 'inbox_ops.rate_limit_failed' })
      return checkFallback(key, Date.now(), config)
    }
  }

  if (!cache) return checkFallback(key, Date.now(), config)
  const previous = pending.get(key) ?? Promise.resolve({ allowed: true })
  const check = previous.then(() => checkCachedRateLimit(cache, key, tenantId, config))
  pending.set(key, check)
  try {
    return await check
  } finally {
    if (pending.get(key) === check) pending.delete(key)
  }
}

async function checkCachedRateLimit(
  cache: CacheStrategy | null,
  key: string,
  tenantId?: string,
  config: RateLimitConfig = DEFAULT_CONFIG,
): Promise<RateLimitResult> {
  const now = Date.now()

  // Fail CLOSED: when the shared cache is unavailable, fall back to a bounded
  // process-local limiter instead of waving every request through.
  if (!cache) {
    return checkFallback(key, now, config)
  }

  const cacheKey = `inbox_ops:rate_limit:${key}`

  try {
    const raw = await cache.get(cacheKey)
    const timestamps: number[] = Array.isArray(raw) ? (raw as number[]) : []

    const { result, nextTimestamps } = evaluate(timestamps, now, config)
    if (!result.allowed) {
      return result
    }

    const tags = tenantId ? [`inbox_ops:rate_limit:${tenantId}`] : []
    await cache.set(cacheKey, nextTimestamps, { ttl: DAY_MS, tags })

    return result
  } catch {
    // Cache error: do not fail open — apply the process-local limiter so a
    // degraded cache cannot be used to bypass throttling.
    return checkFallback(key, now, config)
  }
}

// Exposed for tests to reset process-local state between cases.
export function __resetRateLimiterFallback(): void {
  fallbackBuckets.clear()
  nextFallbackPruneAt = 0
}
