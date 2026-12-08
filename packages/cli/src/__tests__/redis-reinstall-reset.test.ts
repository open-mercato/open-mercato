import { resetRedisForReinstall, type ReinstallRedisClient } from '../lib/redis-reinstall-reset'

function createFakeRedis(keys: string[]) {
  const store = new Set(keys)
  const client: ReinstallRedisClient & { store: Set<string>; flushed: boolean } = {
    store,
    flushed: false,
    flushall: async () => {
      client.flushed = true
      store.clear()
    },
    scan: async (_cursor, _match, pattern) => {
      const prefix = pattern.slice(0, -1)
      return ['0', [...store].filter((key) => key.startsWith(prefix))]
    },
    unlink: async (...toDelete) => {
      for (const key of toDelete) store.delete(key)
      return toDelete.length
    },
  }
  return client
}

describe('resetRedisForReinstall', () => {
  it('flushes the whole database when REDIS_KEY_PREFIX is unset', async () => {
    const redis = createFakeRedis(['bull:events:id', 'cache:x'])
    expect(await resetRedisForReinstall(redis, {})).toEqual({ kind: 'flushed' })
    expect(redis.flushed).toBe(true)
  })

  it('removes only this deployment\'s keys on a shared Redis', async () => {
    const redis = createFakeRedis(['om-pr42:bull:events:id', 'om-pr42:cache:x', 'om-prod:bull:events:id', 'bull:events:id'])
    expect(await resetRedisForReinstall(redis, { REDIS_KEY_PREFIX: 'om-pr42' })).toEqual({
      kind: 'prefix-cleared',
      prefix: 'om-pr42',
      deletedKeys: 2,
    })
    expect(redis.flushed).toBe(false)
    expect([...redis.store].sort()).toEqual(['bull:events:id', 'om-prod:bull:events:id'])
  })
})
