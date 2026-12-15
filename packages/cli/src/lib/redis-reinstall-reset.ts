import { getRedisKeyPrefix } from '@open-mercato/shared/lib/redis/keyPrefix'

export type ReinstallRedisClient = {
  flushall: () => Promise<unknown>
  scan: (cursor: string, matchKeyword: 'MATCH', pattern: string, countKeyword: 'COUNT', count: number) => Promise<[string, string[]]>
  unlink: (...keys: string[]) => Promise<unknown>
}

export type ReinstallRedisResetResult =
  | { kind: 'flushed' }
  | { kind: 'prefix-cleared'; prefix: string; deletedKeys: number }

const DEFAULT_RATE_LIMIT_KEY_PREFIX = 'rl'
const DEFAULT_DOCUMENTS_COLLAB_REDIS_PREFIX = 'open-mercato:documents:collab'

function buildReinstallScanPatterns(
  prefix: string,
  env: Record<string, string | undefined>,
): string[] {
  const patterns = new Set<string>([
    `${prefix}:bull:*`,
    `${prefix}:cache:*`,
    `${prefix}:tag:*`,
    `${prefix}:om:maintenance:*`,
  ])

  const rawRateLimitPrefix = env.RATE_LIMIT_KEY_PREFIX
  const rateLimitPrefix = rawRateLimitPrefix === undefined
    ? DEFAULT_RATE_LIMIT_KEY_PREFIX
    : rawRateLimitPrefix.trim().replace(/:+$/, '')
  if (rateLimitPrefix.length > 0) {
    patterns.add(`${prefix}:${rateLimitPrefix}:*`)
  }

  const rawCollabPrefix = env.DOCUMENTS_COLLAB_REDIS_PREFIX?.trim().replace(/:+$/, '')
  const collabPrefix = rawCollabPrefix && rawCollabPrefix.length > 0
    ? rawCollabPrefix
    : DEFAULT_DOCUMENTS_COLLAB_REDIS_PREFIX
  patterns.add(`${prefix}:${collabPrefix}:*`)

  return Array.from(patterns)
}

/**
 * Reinstall reset for Redis. Without `REDIS_KEY_PREFIX` the whole database is flushed, as
 * before. With a prefix the Redis is assumed to be shared with other environments, so only
 * this deployment's owned subsystem key roots (`<prefix>:bull:*`, `<prefix>:cache:*`, etc.)
 * are removed, preserving nested deployment prefixes such as `<prefix>:preview:*`. On Redis
 * Cluster the SCAN covers the node the client is connected to only.
 */
export async function resetRedisForReinstall(
  redis: ReinstallRedisClient,
  env: Record<string, string | undefined> = process.env,
): Promise<ReinstallRedisResetResult> {
  const prefix = getRedisKeyPrefix(env)
  if (!prefix) {
    await redis.flushall()
    return { kind: 'flushed' }
  }
  const patterns = buildReinstallScanPatterns(prefix, env)
  const seenKeys = new Set<string>()
  let deletedKeys = 0
  for (const pattern of patterns) {
    let cursor = '0'
    do {
      const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500)
      cursor = nextCursor
      const uniqueBatch = batch.filter((key) => {
        if (seenKeys.has(key)) return false
        seenKeys.add(key)
        return true
      })
      if (uniqueBatch.length > 0) {
        await redis.unlink(...uniqueBatch)
        deletedKeys += uniqueBatch.length
      }
    } while (cursor !== '0')
  }
  return { kind: 'prefix-cleared', prefix, deletedKeys }
}
