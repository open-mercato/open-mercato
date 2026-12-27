import { parseRedisUrl } from '@open-mercato/shared/lib/redis/connection'
import { getRedisKeyPrefix } from '@open-mercato/shared/lib/redis/keyPrefix'

export function parseReinstallRedisConnection(value: string) {
  const invalidTarget = () => new Error('[internal] Invalid Redis reset target')
  let target: URL
  try {
    target = new URL(value)
    decodeURIComponent(target.username)
    decodeURIComponent(target.password)
  } catch {
    throw invalidTarget()
  }
  if (!['redis:', 'rediss:'].includes(target.protocol) || !target.hostname || !/^\/\d*$/.test(target.pathname || '/')) {
    throw invalidTarget()
  }
  const database = Number(target.pathname.slice(1) || '0')
  if (!Number.isSafeInteger(database) || database < 0) throw invalidTarget()
  return { ...parseRedisUrl(value), db: database }
}

export type ReinstallRedisClient = {
  flushdb: () => Promise<unknown>
  scan: (cursor: string, matchKeyword: 'MATCH', pattern: string, countKeyword: 'COUNT', count: number) => Promise<[string, string[]]>
  unlink: (...keys: string[]) => Promise<unknown>
}

export type ReinstallRedisResetResult =
  | { kind: 'flushed' }
  | { kind: 'prefix-cleared'; prefix: string; deletedKeys: number }

const DEFAULT_RATE_LIMIT_KEY_PREFIX = 'rl'
const DEFAULT_DOCUMENTS_COLLAB_ROOT = 'open-mercato:documents:collab'
const MAINTENANCE_ROOT = 'om:maintenance'

function trimRoot(value: string): string {
  return value.trim().replace(/^:+|:+$/g, '')
}

function reinstallRoots(
  env: Record<string, string | undefined>,
): string[] {
  const roots = new Set<string>(['bull', 'cache', 'tag', MAINTENANCE_ROOT])

  const rawRateLimitPrefix = env.RATE_LIMIT_KEY_PREFIX
  const rateLimitPrefix = rawRateLimitPrefix === undefined
    ? DEFAULT_RATE_LIMIT_KEY_PREFIX
    : trimRoot(rawRateLimitPrefix)
  if (rateLimitPrefix.length > 0) roots.add(rateLimitPrefix)

  const collabPrefix = trimRoot(env.DOCUMENTS_COLLAB_REDIS_PREFIX ?? '')
  roots.add(collabPrefix || DEFAULT_DOCUMENTS_COLLAB_ROOT)

  return Array.from(roots)
}

/**
 * Without REDIS_KEY_PREFIX only the selected logical database is flushed. On shared Redis,
 * every key under <prefix>:<root>: is removed for each subsystem root this
 * deployment writes (queues, cache, tags, rate limiting, documents
 * collaboration, maintenance store). REDIS_KEY_PREFIX rejects the reserved
 * roots in every segment, so no other deployment's prefix can start with
 * <prefix>:bull, <prefix>:cache, <prefix>:tag or <prefix>:rl. On Redis
 * Cluster the SCAN covers the node the client is connected to only.
 */
export async function resetRedisForReinstall(
  redis: ReinstallRedisClient,
  env: Record<string, string | undefined> = process.env,
): Promise<ReinstallRedisResetResult> {
  const prefix = getRedisKeyPrefix(env)
  if (!prefix) {
    await redis.flushdb()
    return { kind: 'flushed' }
  }
  const seenKeys = new Set<string>()
  let deletedKeys = 0
  for (const root of reinstallRoots(env)) {
    const ownedPrefix = `${prefix}:${root}:`
    const pattern = `${ownedPrefix}*`
    let cursor = '0'
    do {
      const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500)
      cursor = nextCursor
      const uniqueBatch = batch.filter((key) => {
        if (!key.startsWith(ownedPrefix) || seenKeys.has(key)) return false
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
