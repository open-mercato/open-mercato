import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible'
import { z } from 'zod'

export const MEMORY_RATE_LIMIT_PROVIDER_ID = 'open-mercato/memory' as const

export type MemoryRateLimiterOptions = {
  keyPrefix?: string
  points: number
  duration: number
  blockDuration?: number
}

export type MemoryNormalizedLimit = {
  points: number
  durationSec: number
  blockDurationSec: number
}

export type MemoryRateLimitDecision = {
  allowed: boolean
  consumedPoints: number
  remainingPoints: number
  msBeforeNext: number
}

export type MemoryRateLimitStore = {
  consume(bucketKey: string, limit: MemoryNormalizedLimit, weight?: number): Promise<MemoryRateLimitDecision>
  get(bucketKey: string, limit: MemoryNormalizedLimit): Promise<MemoryRateLimitDecision | null>
  delete(bucketKey: string): Promise<void>
  penalty(bucketKey: string, points: number, limit: MemoryNormalizedLimit): Promise<MemoryRateLimitDecision>
  reward(bucketKey: string, points: number, limit: MemoryNormalizedLimit): Promise<MemoryRateLimitDecision>
  block(bucketKey: string, durationSec: number, limit: MemoryNormalizedLimit): Promise<void>
  healthcheck(): Promise<{ ok: boolean; latencyMs?: number; detail?: string }>
  close(): Promise<void>
}

export const settings = z.object({
  keyPrefix: z.string().trim().min(1).max(64).optional(),
}).strict().default({})

export type MemoryRateLimitProviderSettings = z.infer<typeof settings>

/**
 * Construct a stock in-memory `RateLimiterMemory` instance backed by `rate-limiter-flexible`.
 */
export function createMemoryRateLimiter(options: MemoryRateLimiterOptions): RateLimiterMemory {
  return new RateLimiterMemory({
    keyPrefix: options.keyPrefix ?? 'rl',
    points: options.points,
    duration: options.duration,
    blockDuration: options.blockDuration ?? 0,
  })
}

function toDecision(res: RateLimiterRes, allowed: boolean): MemoryRateLimitDecision {
  return {
    allowed,
    consumedPoints: res.consumedPoints,
    remainingPoints: Math.max(0, res.remainingPoints),
    msBeforeNext: res.msBeforeNext,
  }
}

/**
 * Create a v1-compatible in-memory `RateLimitStore` backed by `RateLimiterMemory`.
 */
export function createMemoryRateLimitStore(options: { keyPrefix?: string } = {}): MemoryRateLimitStore {
  const keyPrefix = options.keyPrefix ?? 'rl'
  const limiters = new Map<string, RateLimiterMemory>()
  const keyLimiters = new Map<string, Set<RateLimiterMemory>>()

  const limiterFor = (limit: MemoryNormalizedLimit): RateLimiterMemory => {
    const cacheKey = `${limit.points}:${limit.durationSec}:${limit.blockDurationSec}`
    let limiter = limiters.get(cacheKey)
    if (!limiter) {
      limiter = createMemoryRateLimiter({
        keyPrefix,
        points: limit.points,
        duration: limit.durationSec,
        blockDuration: limit.blockDurationSec,
      })
      limiters.set(cacheKey, limiter)
    }
    return limiter
  }

  const track = (bucketKey: string, limiter: RateLimiterMemory) => {
    let set = keyLimiters.get(bucketKey)
    if (!set) {
      set = new Set()
      keyLimiters.set(bucketKey, set)
    }
    set.add(limiter)
  }

  return {
    async consume(bucketKey: string, limit: MemoryNormalizedLimit, weight = 1): Promise<MemoryRateLimitDecision> {
      const limiter = limiterFor(limit)
      track(bucketKey, limiter)
      const safeWeight = Number.isFinite(weight) && weight > 0 ? Math.floor(weight) : 1
      try {
        const res = await limiter.consume(bucketKey, safeWeight)
        return toDecision(res, true)
      } catch (error) {
        if (error instanceof RateLimiterRes) {
          return toDecision(error, false)
        }
        throw error
      }
    },

    async get(bucketKey: string, limit: MemoryNormalizedLimit): Promise<MemoryRateLimitDecision | null> {
      const limiter = limiterFor(limit)
      const res = await limiter.get(bucketKey)
      return res ? toDecision(res, res.remainingPoints > 0) : null
    },

    async delete(bucketKey: string): Promise<void> {
      const tracked = keyLimiters.get(bucketKey)
      if (tracked) {
        await Promise.all([...tracked].map((limiter) => limiter.delete(bucketKey)))
        keyLimiters.delete(bucketKey)
        return
      }
      await Promise.all([...limiters.values()].map((limiter) => limiter.delete(bucketKey)))
    },

    async penalty(bucketKey: string, points: number, limit: MemoryNormalizedLimit): Promise<MemoryRateLimitDecision> {
      const limiter = limiterFor(limit)
      track(bucketKey, limiter)
      const safePoints = Number.isFinite(points) && points > 0 ? Math.floor(points) : 0
      const res = await limiter.penalty(bucketKey, safePoints)
      return toDecision(res, res.remainingPoints > 0)
    },

    async reward(bucketKey: string, points: number, limit: MemoryNormalizedLimit): Promise<MemoryRateLimitDecision> {
      const limiter = limiterFor(limit)
      track(bucketKey, limiter)
      const safePoints = Number.isFinite(points) && points > 0 ? Math.floor(points) : 0
      const existing = await limiter.get(bucketKey)
      const current = existing ? Math.max(0, existing.consumedPoints) : 0
      const effectiveReward = Math.min(safePoints, current)
      const res = await limiter.reward(bucketKey, effectiveReward)
      return toDecision(res, res.remainingPoints > 0)
    },

    async block(bucketKey: string, durationSec: number, limit: MemoryNormalizedLimit): Promise<void> {
      const limiter = limiterFor(limit)
      track(bucketKey, limiter)
      const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? Math.floor(durationSec) : 0
      await limiter.block(bucketKey, safeDuration)
    },

    async healthcheck() {
      return { ok: true, latencyMs: 0, detail: 'memory' }
    },

    async close() {
      limiters.clear()
      keyLimiters.clear()
    },
  }
}

export const memoryRateLimitProvider = {
  apiVersion: 1 as const,
  id: MEMORY_RATE_LIMIT_PROVIDER_ID,
  settings,
  capability: () => ({ placement: 'local' as const }),
  create: (config: MemoryRateLimitProviderSettings, context: { namespace: string }): MemoryRateLimitStore =>
    createMemoryRateLimitStore({ keyPrefix: config.keyPrefix ?? context.namespace }),
  redact: (config: MemoryRateLimitProviderSettings) => ({ keyPrefix: config.keyPrefix ?? 'namespace' }),
}

export function memoryRateLimitProviderRegistration(options: { settings?: () => unknown } = {}) {
  return {
    id: MEMORY_RATE_LIMIT_PROVIDER_ID,
    load: async () => memoryRateLimitProvider,
    settings: options.settings ?? (() => ({})),
  }
}

export { RateLimiterMemory, RateLimiterRes }
