import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getRedisKeyPrefix, prefixRedisKey } from '@open-mercato/shared/lib/redis/keyPrefix'
import type { RateLimitConfig, RateLimitGlobalConfig, RateLimitStrategy } from './types'

const VALID_STRATEGIES: RateLimitStrategy[] = ['memory', 'redis']
const logger = createLogger('ratelimit').child({ component: 'config' })

/**
 * Whether rate limiting is switched on, read without validating the rest of the
 * `RATE_LIMIT_*` configuration, so a deployment that disabled rate limiting on purpose
 * is recognised even when an unused setting such as `RATE_LIMIT_STRATEGY` is invalid.
 */
export function readRateLimitEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const integrationTest = parseBooleanWithDefault(env.OM_INTEGRATION_TEST, false)
  if (integrationTest && env.NODE_ENV !== 'production') {
    return env.OM_TEST_MODE === '1' && env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
  }
  return parseBooleanWithDefault(env.RATE_LIMIT_ENABLED, true)
}

export function readRateLimitConfig(env: Record<string, string | undefined> = process.env): RateLimitGlobalConfig {
  const enabled = readRateLimitEnabled(env)
  const rawProviderId = env.OM_RATE_LIMIT_PROVIDER?.trim()
  const providerId = rawProviderId && rawProviderId.length > 0 ? rawProviderId : undefined
  const rawNamespace = env.OM_RATE_LIMIT_NAMESPACE?.trim()
  const namespace = rawNamespace && rawNamespace.length > 0 ? rawNamespace : undefined

  const rawStrategy = (env.RATE_LIMIT_STRATEGY ?? 'memory') as RateLimitStrategy
  if (!providerId && !VALID_STRATEGIES.includes(rawStrategy)) {
    throw new Error(`Invalid RATE_LIMIT_STRATEGY "${rawStrategy}". Must be one of: ${VALID_STRATEGIES.join(', ')}`)
  }
  const strategy: RateLimitStrategy = VALID_STRATEGIES.includes(rawStrategy) ? rawStrategy : 'memory'

  const trustProxyDepth = parseTrustProxyDepth(env.RATE_LIMIT_TRUST_PROXY_DEPTH)

  return {
    enabled,
    strategy,
    keyPrefix: resolveRateLimitKeyPrefix(env.RATE_LIMIT_KEY_PREFIX ?? 'rl'),
    redisUrl: env.REDIS_URL,
    trustProxyDepth,
    ...(providerId !== undefined ? { providerId } : {}),
    ...(namespace !== undefined ? { namespace } : {}),
  }
}

function resolveRateLimitKeyPrefix(configured: string): string {
  return configured ? prefixRedisKey(configured) : getRedisKeyPrefix() ?? ''
}

/**
 * Read per-endpoint rate limit config from environment variables with hardcoded defaults.
 * Environment variable names follow the pattern: RATE_LIMIT_{PREFIX}_POINTS, RATE_LIMIT_{PREFIX}_DURATION, etc.
 */
export function readEndpointRateLimitConfig(
  envPrefix: string,
  defaults: { points: number; duration: number; blockDuration?: number; keyPrefix: string },
): RateLimitConfig {
  return {
    points: parsePositiveInt(process.env[`RATE_LIMIT_${envPrefix}_POINTS`]) ?? defaults.points,
    duration: parsePositiveInt(process.env[`RATE_LIMIT_${envPrefix}_DURATION`]) ?? defaults.duration,
    blockDuration: parsePositiveInt(process.env[`RATE_LIMIT_${envPrefix}_BLOCK_DURATION`]) ?? defaults.blockDuration,
    keyPrefix: defaults.keyPrefix,
  }
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/**
 * Read trusted reverse-proxy depth directly from environment without
 * initializing or validating the rate-limiter service or backing store.
 */
export function readRateLimitTrustProxyDepth(
  env: Record<string, string | undefined> = process.env,
): number {
  return parseTrustProxyDepth(env.RATE_LIMIT_TRUST_PROXY_DEPTH)
}

function parseTrustProxyDepth(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0
  const parsed = Number(raw)
  if (Number.isInteger(parsed) && parsed >= 0) return parsed
  logger.warn('Invalid RATE_LIMIT_TRUST_PROXY_DEPTH; using safe direct mode', { value: raw })
  return 0
}
