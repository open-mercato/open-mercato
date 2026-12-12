import { createHash } from 'node:crypto'
import {
  RateLimitProviderError,
  type NormalizedRateLimit,
  type RateLimitStore,
  type RateLimitStoreDecision,
  type RateLimitStoreHealthcheckResult,
} from '@open-mercato/shared/lib/ratelimit/provider'

export type RateLimitLuaScriptName = 'consume' | 'get' | 'delete' | 'penalty' | 'reward' | 'block'

export type RateLimitLuaScript = {
  readonly name: RateLimitLuaScriptName
  readonly source: string
  readonly sha1: string
}

/**
 * Minimal Redis/Valkey ACL allowlist required by the single-key Lua scripts
 * (plus `EVALSHA`, `EVAL`, and `PING`). Never uses `TIME` or multi-key commands.
 */
export const RATE_LIMIT_LUA_ACL_COMMANDS = [
  'evalsha',
  'eval',
  'hmget',
  'hset',
  'hincrby',
  'del',
  'pttl',
  'pexpire',
  'persist',
  'ping',
] as const

/**
 * Format the single-key bucket address `${namespace}:rl:{${opaqueBucketKey}}`.
 * Uses a Redis hash-tag on the opaque HMAC digest and never double-prefixes `REDIS_KEY_PREFIX`.
 */
export function formatRateLimitRedisKey(namespace: string, opaqueBucketKey: string): string {
  return `${namespace}:rl:{${opaqueBucketKey}}`
}

function sha1Hex(source: string): string {
  return createHash('sha1').update(source, 'utf8').digest('hex')
}

function defineScript(name: RateLimitLuaScriptName, source: string): RateLimitLuaScript {
  const normalized = source.trim()
  return Object.freeze({
    name,
    source: normalized,
    sha1: sha1Hex(normalized),
  })
}

/**
 * Single-key (`KEYS[1]`) deterministic Lua scripts reconciled with stock `rate-limiter-flexible`:
 * - Uses only `HMGET`, `HSET`, `HINCRBY`, `DEL`, `PTTL`, `PEXPIRE`, `PERSIST` on `KEYS[1]`.
 * - Zero `redis.call('TIME')` (deterministic replication safe across AWS/GCP/Azure/Upstash).
 * - Explicitly distinguishes `PTTL == -2` (missing/expired), `PTTL == -1` (indefinite), `PTTL > 0`.
 * - Triggers `blockDurationMs` ONLY on the crossing call (`consumed > points and consumed <= points + weight`).
 */
export const RATE_LIMIT_LUA_SCRIPTS: Readonly<Record<RateLimitLuaScriptName, RateLimitLuaScript>> = Object.freeze({
  consume: defineScript(
    'consume',
    `
local key = KEYS[1]
local points = tonumber(ARGV[1])
local durationMs = tonumber(ARGV[2])
local blockDurationMs = tonumber(ARGV[3])
local weight = tonumber(ARGV[4])
local pttl = redis.call('PTTL', key)
local consumed
local ttl
if pttl == -2 then
  consumed = weight
  redis.call('HSET', key, 'p', consumed)
  if durationMs > 0 then
    redis.call('PEXPIRE', key, durationMs)
    ttl = durationMs
  else
    redis.call('PERSIST', key)
    ttl = -1
  end
else
  consumed = redis.call('HINCRBY', key, 'p', weight)
  ttl = pttl
end
if blockDurationMs > 0 and consumed > points and consumed <= (points + weight) then
  redis.call('PEXPIRE', key, blockDurationMs)
  ttl = blockDurationMs
end
local remaining = points - consumed
if remaining < 0 then
  remaining = 0
end
local allowed = 0
if consumed <= points then
  allowed = 1
end
return { allowed, consumed, remaining, ttl }
`,
  ),

  get: defineScript(
    'get',
    `
local key = KEYS[1]
local points = tonumber(ARGV[1])
local pttl = redis.call('PTTL', key)
if pttl == -2 then
  return nil
end
local raw = redis.call('HMGET', key, 'p')
local consumed = tonumber(raw[1] or '0')
local remaining = points - consumed
if remaining < 0 then
  remaining = 0
end
local allowed = 0
if remaining > 0 then
  allowed = 1
end
return { allowed, consumed, remaining, pttl }
`,
  ),

  delete: defineScript(
    'delete',
    `
local key = KEYS[1]
return redis.call('DEL', key)
`,
  ),

  penalty: defineScript(
    'penalty',
    `
local key = KEYS[1]
local points = tonumber(ARGV[1])
local durationMs = tonumber(ARGV[2])
local addPoints = tonumber(ARGV[3])
local pttl = redis.call('PTTL', key)
local consumed
local ttl
if pttl == -2 then
  consumed = addPoints
  redis.call('HSET', key, 'p', consumed)
  if durationMs > 0 then
    redis.call('PEXPIRE', key, durationMs)
    ttl = durationMs
  else
    redis.call('PERSIST', key)
    ttl = -1
  end
else
  consumed = redis.call('HINCRBY', key, 'p', addPoints)
  ttl = pttl
end
local remaining = points - consumed
if remaining < 0 then
  remaining = 0
end
local allowed = 0
if consumed <= points then
  allowed = 1
end
return { allowed, consumed, remaining, ttl }
`,
  ),

  reward: defineScript(
    'reward',
    `
local key = KEYS[1]
local points = tonumber(ARGV[1])
local durationMs = tonumber(ARGV[2])
local subPoints = tonumber(ARGV[3])
local pttl = redis.call('PTTL', key)
local consumed
local ttl
if pttl == -2 then
  consumed = 0
  redis.call('HSET', key, 'p', 0)
  if durationMs > 0 then
    redis.call('PEXPIRE', key, durationMs)
    ttl = durationMs
  else
    redis.call('PERSIST', key)
    ttl = -1
  end
else
  local raw = redis.call('HMGET', key, 'p')
  local current = tonumber(raw[1] or '0')
  consumed = current - subPoints
  if consumed < 0 then
    consumed = 0
  end
  redis.call('HSET', key, 'p', consumed)
  ttl = pttl
end
local remaining = points - consumed
if remaining < 0 then
  remaining = 0
end
local allowed = 0
if consumed <= points then
  allowed = 1
end
return { allowed, consumed, remaining, ttl }
`,
  ),

  block: defineScript(
    'block',
    `
local key = KEYS[1]
local points = tonumber(ARGV[1])
local blockDurationMs = tonumber(ARGV[2])
local consumed = points + 1
redis.call('HSET', key, 'p', consumed)
if blockDurationMs > 0 then
  redis.call('PEXPIRE', key, blockDurationMs)
else
  redis.call('PERSIST', key)
end
return 1
`,
  ),
})

export function isNoScriptError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /\bNOSCRIPT\b/i.test(message)
}

export function parseLuaDecisionTuple(raw: unknown, providerId: string): RateLimitStoreDecision {
  if (!Array.isArray(raw) || raw.length < 4) {
    throw new RateLimitProviderError(
      'unavailable',
      `Rate-limit provider "${providerId}" returned an unexpected Lua decision payload`,
      { providerId },
    )
  }
  const allowedNum = Number(raw[0])
  const consumedPoints = Number(raw[1])
  const remainingPoints = Number(raw[2])
  const msBeforeNext = Number(raw[3])
  if (
    !Number.isFinite(allowedNum)
    || !Number.isFinite(consumedPoints)
    || !Number.isFinite(remainingPoints)
    || !Number.isFinite(msBeforeNext)
  ) {
    throw new RateLimitProviderError(
      'unavailable',
      `Rate-limit provider "${providerId}" returned non-numeric Lua decision fields`,
      { providerId },
    )
  }
  return {
    allowed: allowedNum === 1,
    consumedPoints,
    remainingPoints: Math.max(0, remainingPoints),
    msBeforeNext: msBeforeNext === -1 ? -1 : Math.max(0, msBeforeNext),
  }
}

export type LuaScriptExecutor = (
  script: RateLimitLuaScript,
  key: string,
  args: ReadonlyArray<string | number>,
) => Promise<unknown>

export type LuaRateLimitStoreOptions = {
  providerId: string
  namespace: string
  evalScript: LuaScriptExecutor
  healthcheck: () => Promise<RateLimitStoreHealthcheckResult>
  close: () => Promise<void>
}

/**
 * Shared v1 `RateLimitStore` implementation backed by any single-key Lua script
 * executor (both managed `ioredis` RESP clients in `./resp` and Upstash HTTPS REST).
 */
export function createLuaRateLimitStore(options: LuaRateLimitStoreOptions): RateLimitStore {
  const { providerId, namespace, evalScript } = options
  const keyFor = (bucketKey: string) => formatRateLimitRedisKey(namespace, bucketKey)

  return {
    async consume(bucketKey: string, limit: NormalizedRateLimit, weight = 1): Promise<RateLimitStoreDecision> {
      const safeWeight = Number.isFinite(weight) && weight > 0 ? Math.floor(weight) : 1
      const raw = await evalScript(RATE_LIMIT_LUA_SCRIPTS.consume, keyFor(bucketKey), [
        limit.points,
        limit.durationSec * 1000,
        limit.blockDurationSec * 1000,
        safeWeight,
      ])
      return parseLuaDecisionTuple(raw, providerId)
    },

    async get(bucketKey: string, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision | null> {
      const raw = await evalScript(RATE_LIMIT_LUA_SCRIPTS.get, keyFor(bucketKey), [limit.points])
      if (raw === null || raw === undefined) return null
      return parseLuaDecisionTuple(raw, providerId)
    },

    async delete(bucketKey: string): Promise<void> {
      await evalScript(RATE_LIMIT_LUA_SCRIPTS.delete, keyFor(bucketKey), [])
    },

    async penalty(bucketKey: string, points: number, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision> {
      const safePoints = Number.isFinite(points) && points > 0 ? Math.floor(points) : 0
      const raw = await evalScript(RATE_LIMIT_LUA_SCRIPTS.penalty, keyFor(bucketKey), [
        limit.points,
        limit.durationSec * 1000,
        safePoints,
      ])
      return parseLuaDecisionTuple(raw, providerId)
    },

    async reward(bucketKey: string, points: number, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision> {
      const safePoints = Number.isFinite(points) && points > 0 ? Math.floor(points) : 0
      const raw = await evalScript(RATE_LIMIT_LUA_SCRIPTS.reward, keyFor(bucketKey), [
        limit.points,
        limit.durationSec * 1000,
        safePoints,
      ])
      return parseLuaDecisionTuple(raw, providerId)
    },

    async block(bucketKey: string, durationSec: number, limit: NormalizedRateLimit): Promise<void> {
      const safeDurationMs = Number.isFinite(durationSec) && durationSec > 0 ? Math.floor(durationSec) * 1000 : 0
      await evalScript(RATE_LIMIT_LUA_SCRIPTS.block, keyFor(bucketKey), [limit.points, safeDurationMs])
    },

    healthcheck: options.healthcheck,
    close: options.close,
  }
}
