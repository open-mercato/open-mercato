/**
 * Redis URL resolution and wire-protocol constant shared by the cache packages so
 * the stock Redis strategy does not depend on `@open-mercato/shared`, which
 * `@open-mercato/cache` does not (and cannot, without a cycle) declare.
 * `@open-mercato/shared/lib/redis/connection` re-exports these unchanged.
 */

/**
 * RESP wire protocol version, mirroring ioredis' own `ProtocolVersion` union.
 * Declared locally because ioredis is an optional peer of the packages that
 * consume these options.
 */
export type RedisProtocolVersion = 2 | 3

/**
 * Wire protocol every Redis client in the monorepo negotiates.
 *
 * ioredis 6 switched its default from RESP2 to RESP3. RESP3 changes the reply
 * shape of map-style commands and delivers pub/sub over push frames instead of
 * ordinary replies, which neither BullMQ nor rate-limiter-flexible declare
 * support for. Pinning the protocol keeps the client byte-compatible with the
 * ioredis 5 behaviour the rest of the stack was built and tested against.
 * Adopting RESP3 is a deliberate, separately testable change — not a side
 * effect of a version bump.
 */
export const REDIS_WIRE_PROTOCOL: RedisProtocolVersion = 2

/**
 * Resolve a Redis URL from environment variables.
 *
 * Priority: <PREFIX>_REDIS_URL  →  REDIS_URL  →  null
 *
 * Returns null when no env var is set. Callers MUST NOT assume a
 * localhost default — silently connecting to localhost masks missing
 * configuration and stalls on platforms where nothing listens there
 * (e.g., WSL2 without a local Redis).
 */
export function getRedisUrl(prefix?: string): string | null {
  if (prefix) {
    const prefixed = process.env[`${prefix}_REDIS_URL`]
    if (prefixed) return prefixed
  }
  return process.env.REDIS_URL || null
}

/**
 * Like getRedisUrl, but throws a descriptive error when Redis is not
 * configured. Use from code paths that require Redis (e.g. BullMQ
 * async queue, Redis cache strategy, scheduler service).
 */
export function getRedisUrlOrThrow(prefix?: string): string {
  const url = getRedisUrl(prefix)
  if (url) return url
  const which = prefix ? `${prefix}_REDIS_URL or REDIS_URL` : 'REDIS_URL'
  throw new Error(
    `Redis URL is not configured. Set ${which} in your environment to use a Redis-backed strategy.`
  )
}

export const REDIS_KEY_PREFIX_ENV = 'REDIS_KEY_PREFIX'

export type RedisKeyPrefixEnv = Record<string, string | undefined>

const REDIS_KEY_PREFIX_PATTERN = /^[A-Za-z0-9{](?:[A-Za-z0-9._:{}-]{0,62}[A-Za-z0-9}])?$/
const BALANCED_HASH_TAG_PATTERN = /^[^{}]*(?:\{[^{}]+\}[^{}]*)?$/
const RESERVED_REDIS_KEY_ROOTS = new Set(['bull', 'cache', 'tag', 'rl'])

function isAcceptedRedisKeyPrefix(value: string): boolean {
  if (!REDIS_KEY_PREFIX_PATTERN.test(value) || !BALANCED_HASH_TAG_PATTERN.test(value)) return false
  const firstSegment = value.split(':')[0].replace(/[{}]/g, '')
  return !RESERVED_REDIS_KEY_ROOTS.has(firstSegment)
}

type ResolvedRedisKeyPrefix = { raw: string | undefined; prefix: string | null }

const resolvedRedisKeyPrefixes = new WeakMap<RedisKeyPrefixEnv, ResolvedRedisKeyPrefix>()

function normalizeRedisKeyPrefix(raw: string | undefined): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  const value = trimmed.endsWith(':') ? trimmed.slice(0, -1) : trimmed
  if (!trimmed) return null
  if (!isAcceptedRedisKeyPrefix(value)) {
    throw new Error(
      `[internal] ${REDIS_KEY_PREFIX_ENV} must be 1-64 characters of letters, digits, ".", "_", ":", "-" and at most one balanced "{...}" hash tag, starting and ending with a letter, digit or brace, and must not start with the reserved roots bull, cache, tag or rl`,
    )
  }
  return value
}

/**
 * Global namespace for every Redis key the framework writes (queues, scheduler,
 * legacy cache, rate limiting, documents collaboration, maintenance store).
 *
 * Returns null when `REDIS_KEY_PREFIX` is unset so callers keep today's key names.
 * The value is used verbatim (one trailing `:` stripped); Redis Cluster users add
 * hash-tag braces themselves, e.g. `{om-prod}`. Invalid values throw.
 */
export function getRedisKeyPrefix(env: RedisKeyPrefixEnv = process.env): string | null {
  const raw = env[REDIS_KEY_PREFIX_ENV]
  const cached = resolvedRedisKeyPrefixes.get(env)
  if (cached && cached.raw === raw) return cached.prefix
  const prefix = normalizeRedisKeyPrefix(raw)
  resolvedRedisKeyPrefixes.set(env, { raw, prefix })
  return prefix
}

/** `${REDIS_KEY_PREFIX}:${key}` when the prefix is set, otherwise `key` unchanged. */
export function prefixRedisKey(key: string, env: RedisKeyPrefixEnv = process.env): string {
  const prefix = getRedisKeyPrefix(env)
  return prefix ? `${prefix}:${key}` : key
}
