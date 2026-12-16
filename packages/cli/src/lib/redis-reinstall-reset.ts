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

/**
 * Without `REDIS_KEY_PREFIX` the client's selected logical database is flushed.
 * With a prefix the Redis is assumed to be shared with other environments, so only
 * this deployment's `<prefix>:*` keys are removed. On Redis Cluster the SCAN covers the
 * node the client is connected to only.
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
  let deletedKeys = 0
  let cursor = '0'
  do {
    const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 500)
    cursor = nextCursor
    if (batch.length > 0) {
      await redis.unlink(...batch)
      deletedKeys += batch.length
    }
  } while (cursor !== '0')
  return { kind: 'prefix-cleared', prefix, deletedKeys }
}
