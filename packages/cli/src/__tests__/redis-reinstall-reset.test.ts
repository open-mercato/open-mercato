import { parseReinstallRedisConnection, resetRedisForReinstall, type ReinstallRedisClient } from '../lib/redis-reinstall-reset'

function createFakeRedis(keys: string[]) {
  const store = new Set(keys)
  const otherDatabase = new Set(['unrelated-app:cache'])
  const client: ReinstallRedisClient = {
    flushdb: jest.fn(async () => store.clear()),
    scan: jest.fn(async (_cursor, _match, pattern) => {
      const prefix = pattern.slice(0, -1)
      return ['0', [...store].filter((key) => key.startsWith(prefix))]
    }),
    unlink: jest.fn(async (...toDelete) => {
      for (const key of toDelete) store.delete(key)
      return toDelete.length
    }),
  }
  return { client, store, otherDatabase }
}

describe('resetRedisForReinstall', () => {
  it('flushes only the selected logical database when REDIS_KEY_PREFIX is unset', async () => {
    const { client, store, otherDatabase } = createFakeRedis(['bull:events:id', 'cache:x'])
    expect(await resetRedisForReinstall(client, {})).toEqual({ kind: 'flushed' })
    expect(client.flushdb).toHaveBeenCalledTimes(1)
    expect(client.scan).not.toHaveBeenCalled()
    expect(store.size).toBe(0)
    expect([...otherDatabase]).toEqual(['unrelated-app:cache'])
  })

  it('removes only this deployment\'s keys on a shared Redis', async () => {
    const { client, store } = createFakeRedis(['om-pr42:bull:events:id', 'om-pr42:cache:x', 'om-prod:bull:events:id', 'bull:events:id'])
    expect(await resetRedisForReinstall(client, { REDIS_KEY_PREFIX: 'om-pr42' })).toEqual({
      kind: 'prefix-cleared',
      prefix: 'om-pr42',
      deletedKeys: 2,
    })
    expect(client.flushdb).not.toHaveBeenCalled()
    expect([...store].sort()).toEqual(['bull:events:id', 'om-prod:bull:events:id'])
  })
})

describe('parseReinstallRedisConnection', () => {
  it.each(['not a URL', 'http://localhost/3', 'redis://localhost/-1', 'redis://localhost/3bad', 'redis://localhost/3/4', 'redis://localhost/1.5', 'redis://localhost/9007199254740992', 'redis://user:%ZZ@localhost/3'])('rejects unsafe target %s', (value) => {
    expect(() => parseReinstallRedisConnection(value)).toThrow('[internal] Invalid Redis reset target')
  })

  it.each([['redis://localhost', 0], ['redis://localhost/', 0], ['redis://localhost/3', 3], ['rediss://user:password@localhost:6380/12', 12]])('preserves the exact database from %s', (value, database) => {
    expect(parseReinstallRedisConnection(String(value)).db).toBe(database)
  })
})
