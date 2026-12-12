import { getRedisKeyPrefix } from '@open-mercato/shared/lib/redis/keyPrefix'

export type ReinstallRedisClient = {
  flushall: () => Promise<unknown>
  scan: (cursor: string, matchKeyword: 'MATCH', pattern: string, countKeyword: 'COUNT', count: number) => Promise<[string, string[]]>
  unlink: (...keys: string[]) => Promise<unknown>
}

export type ReinstallRedisResetResult =
  | { kind: 'flushed' }
  | { kind: 'prefix-cleared'; prefix: string; deletedKeys: number }

/**
 * Reinstall reset for Redis. Without `REDIS_KEY_PREFIX` the whole database is flushed, as
 * before. With a prefix the Redis is assumed to be shared with other environments, so only
 * this deployment's `<prefix>:*` keys are removed. On Redis Cluster the SCAN covers the
 * node the client is connected to only.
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
