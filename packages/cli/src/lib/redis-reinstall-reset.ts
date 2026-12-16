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

function reinstallRoots(
  env: Record<string, string | undefined>,
): string[] {
  const roots = new Set<string>([
    'bull',
    'cache',
    'tag',
  ])

  const rawRateLimitPrefix = env.RATE_LIMIT_KEY_PREFIX
  const rateLimitPrefix = rawRateLimitPrefix === undefined
    ? DEFAULT_RATE_LIMIT_KEY_PREFIX
    : rawRateLimitPrefix.trim().replace(/:+$/, '')
  if (rateLimitPrefix.length > 0) {
    roots.add(rateLimitPrefix)
  }

  const collabPrefix = env.DOCUMENTS_COLLAB_REDIS_PREFIX?.trim().replace(/:+$/, '')
  if (collabPrefix) roots.add(collabPrefix)

  return Array.from(roots).filter((root) => !root.includes(':'))
}

/**
 * Without REDIS_KEY_PREFIX the whole database is flushed. On shared Redis,
 * only direct <prefix>:<root>:<leaf> keys are removed. A longer path could
 * belong to a child deployment named <prefix>:<root> with an arbitrary
 * subsystem root, even when it looks like a local queue key. On Redis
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
        if (key.includes(':', ownedPrefix.length)) return false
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
