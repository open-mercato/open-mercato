import { RateLimiterMemory, RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible'
import { z } from 'zod'

export const REDIS_RATE_LIMIT_PROVIDER_ID = 'open-mercato/redis' as const

export interface RedisRateLimitClient {
  disconnect(): void
  ping?: () => Promise<string>
  del?: (key: string) => Promise<number>
  on?(event: string, listener: (...args: unknown[]) => void): unknown
}

export type RedisRateLimiterOptions = {
  storeClient: RedisRateLimitClient
  keyPrefix?: string
  points: number
  duration: number
  blockDuration?: number
  insuranceLimiter?: RateLimiterMemory
  rejectIfRedisNotReady?: boolean
}

export type RedisNormalizedLimit = {
  points: number
  durationSec: number
  blockDurationSec: number
}

export type RedisRateLimitDecision = {
  allowed: boolean
  consumedPoints: number
  remainingPoints: number
  msBeforeNext: number
}

export type RedisRateLimitStore = {
  consume(bucketKey: string, limit: RedisNormalizedLimit, weight?: number): Promise<RedisRateLimitDecision>
  get(bucketKey: string, limit: RedisNormalizedLimit): Promise<RedisRateLimitDecision | null>
  delete(bucketKey: string): Promise<void>
  penalty(bucketKey: string, points: number, limit: RedisNormalizedLimit): Promise<RedisRateLimitDecision>
  reward(bucketKey: string, points: number, limit: RedisNormalizedLimit): Promise<RedisRateLimitDecision>
  block(bucketKey: string, durationSec: number, limit: RedisNormalizedLimit): Promise<void>
  healthcheck(): Promise<{ ok: boolean; latencyMs?: number; detail?: string }>
  close(): Promise<void>
}

const redisUrlSchema = z
  .string()
  .trim()
  .min(1, 'Redis URL is required')
  .refine((raw) => {
    try {
      const parsed = new URL(raw)
      return parsed.protocol === 'redis:' || parsed.protocol === 'rediss:'
    } catch {
      return false
    }
  }, 'Redis URL must use the redis:// or rediss:// scheme')

export const settings = z.object({
  url: redisUrlSchema,
  keyPrefix: z.string().trim().min(1).max(64).optional(),
}).strict()

export type RedisRateLimitProviderSettings = z.infer<typeof settings>

export function parseSimpleRedisUrl(rawUrl: string): Record<string, unknown> {
  const parsed = new URL(rawUrl)
  const dbPath = parsed.pathname.replace(/^\//, '')
  const db = dbPath ? Number(dbPath) : undefined
  return {
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port ? Number(parsed.port) : 6379,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(Number.isInteger(db) && (db as number) >= 0 ? { db } : {}),
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
  }
}

export async function createRedisRateLimiterClient(options: {
  connectionOptions: Record<string, unknown>
  maxRetriesPerRequest?: number
  autoResendUnfulfilledCommands?: boolean
  onError?: (error: unknown) => void
}): Promise<RedisRateLimitClient> {
  const { default: Redis } = await import('ioredis')
  const client = new Redis({
    ...options.connectionOptions,
    enableOfflineQueue: false,
    maxRetriesPerRequest: options.maxRetriesPerRequest ?? 1,
    ...(options.autoResendUnfulfilledCommands !== undefined
      ? { autoResendUnfulfilledCommands: options.autoResendUnfulfilledCommands }
      : {}),
  })
  if (options.onError) {
    client.on('error', options.onError)
  }
  return client
}

/**
 * Construct a stock `RateLimiterRedis` instance backed by `rate-limiter-flexible`.
 */
export function createRedisRateLimiter(options: RedisRateLimiterOptions): RateLimiterRedis {
  return new RateLimiterRedis({
    storeClient: options.storeClient,
    keyPrefix: options.keyPrefix ?? 'rl',
    points: options.points,
    duration: options.duration,
    blockDuration: options.blockDuration ?? 0,
    ...(options.insuranceLimiter ? { insuranceLimiter: options.insuranceLimiter } : {}),
    rejectIfRedisNotReady: !!options.rejectIfRedisNotReady,
  })
}

function toDecision(res: RateLimiterRes, allowed: boolean): RedisRateLimitDecision {
  return {
    allowed,
    consumedPoints: res.consumedPoints,
    remainingPoints: Math.max(0, res.remainingPoints),
    msBeforeNext: res.msBeforeNext,
  }
}

/**
 * Create a v1-compatible Redis `RateLimitStore` backed by `RateLimiterRedis`.
 */
export function createRedisRateLimitStore(options: {
  storeClient: RedisRateLimitClient
  keyPrefix?: string
}): RedisRateLimitStore {
  const keyPrefix = options.keyPrefix ?? 'rl'
  const limiters = new Map<string, RateLimiterRedis>()

  const limiterFor = (limit: RedisNormalizedLimit): RateLimiterRedis => {
    const cacheKey = `${limit.points}:${limit.durationSec}:${limit.blockDurationSec}`
    let limiter = limiters.get(cacheKey)
    if (!limiter) {
      limiter = createRedisRateLimiter({
        storeClient: options.storeClient,
        keyPrefix,
        points: limit.points,
        duration: limit.durationSec,
        blockDuration: limit.blockDurationSec,
        rejectIfRedisNotReady: true,
      })
      limiters.set(cacheKey, limiter)
    }
    return limiter
  }

  return {
    async consume(bucketKey: string, limit: RedisNormalizedLimit, weight = 1): Promise<RedisRateLimitDecision> {
      const limiter = limiterFor(limit)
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

    async get(bucketKey: string, limit: RedisNormalizedLimit): Promise<RedisRateLimitDecision | null> {
      const limiter = limiterFor(limit)
      const res = await limiter.get(bucketKey)
      return res ? toDecision(res, res.remainingPoints > 0) : null
    },

    async delete(bucketKey: string): Promise<void> {
      if (typeof options.storeClient.del === 'function') {
        await options.storeClient.del(`${keyPrefix}:${bucketKey}`)
        return
      }
      if (limiters.size > 0) {
        await Promise.all([...limiters.values()].map((limiter) => limiter.delete(bucketKey)))
        return
      }
      const fallbackLimiter = createRedisRateLimiter({
        storeClient: options.storeClient,
        keyPrefix,
        points: 1,
        duration: 1,
        rejectIfRedisNotReady: true,
      })
      await fallbackLimiter.delete(bucketKey)
    },

    async penalty(bucketKey: string, points: number, limit: RedisNormalizedLimit): Promise<RedisRateLimitDecision> {
      const limiter = limiterFor(limit)
      const safePoints = Number.isFinite(points) && points > 0 ? Math.floor(points) : 0
      const res = await limiter.penalty(bucketKey, safePoints)
      return toDecision(res, res.remainingPoints > 0)
    },

    async reward(bucketKey: string, points: number, limit: RedisNormalizedLimit): Promise<RedisRateLimitDecision> {
      const limiter = limiterFor(limit)
      const safePoints = Number.isFinite(points) && points > 0 ? Math.floor(points) : 0
      const existing = await limiter.get(bucketKey)
      const current = existing ? Math.max(0, existing.consumedPoints) : 0
      const effectiveReward = Math.min(safePoints, current)
      const res = await limiter.reward(bucketKey, effectiveReward)
      return toDecision(res, res.remainingPoints > 0)
    },

    async block(bucketKey: string, durationSec: number, limit: RedisNormalizedLimit): Promise<void> {
      const limiter = limiterFor(limit)
      const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? Math.floor(durationSec) : 0
      await limiter.block(bucketKey, safeDuration)
    },

    async healthcheck() {
      const startedAt = Date.now()
      try {
        if (typeof options.storeClient.ping === 'function') {
          const pong = await options.storeClient.ping()
          return { ok: pong === 'PONG', latencyMs: Date.now() - startedAt, detail: 'redis' }
        }
        return { ok: true, latencyMs: Date.now() - startedAt, detail: 'redis' }
      } catch {
        return { ok: false, latencyMs: Date.now() - startedAt, detail: 'redis_unavailable' }
      }
    },

    async close() {
      limiters.clear()
      options.storeClient.disconnect()
    },
  }
}

export const redisRateLimitProvider = {
  apiVersion: 1 as const,
  id: REDIS_RATE_LIMIT_PROVIDER_ID,
  settings,
  capability: () => ({ placement: 'shared' as const }),
  async create(
    config: RedisRateLimitProviderSettings,
    context: { namespace: string; logger?: { warn(message: string, meta?: Record<string, unknown>): void } },
  ): Promise<RedisRateLimitStore> {
    const storeClient = await createRedisRateLimiterClient({
      connectionOptions: parseSimpleRedisUrl(config.url),
      maxRetriesPerRequest: 0,
      autoResendUnfulfilledCommands: false,
      onError: (error: unknown) => {
        context.logger?.warn('Redis rate-limit provider connection error', {
          detail: error instanceof Error ? error.message : String(error),
        })
      },
    })
    return createRedisRateLimitStore({
      storeClient,
      keyPrefix: config.keyPrefix ?? `${context.namespace}:rl`,
    })
  },
  redact: (config: RedisRateLimitProviderSettings) => ({
    url: '[redacted]',
    keyPrefix: config.keyPrefix ?? 'namespace',
  }),
}

export function redisRateLimitProviderRegistration(options: { settings?: () => unknown } = {}) {
  return {
    id: REDIS_RATE_LIMIT_PROVIDER_ID,
    load: async () => redisRateLimitProvider,
    settings: options.settings ?? (() => ({ url: process.env.REDIS_URL })),
  }
}

export { RateLimiterRedis, RateLimiterRes }
