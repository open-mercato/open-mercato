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

  it('removes every key under this deployment\'s subsystem roots, including nested queue keys and the maintenance store', async () => {
    const redis = createFakeRedis([
      'om-stg:bull:events:id',
      'om-stg:bull:events:wait',
      'om-stg:bull:scheduler-execution:repeat:job-1',
      'om-stg:cache:x',
      'om-stg:cache:customers:list:1',
      'om-stg:tag:customers',
      'om-stg:rl:login:ip',
      'om-stg:om:maintenance:state',
      'om-stg:om:maintenance:proc:worker-1',
      'om-stg:open-mercato:documents:collab:doc-1',
      'om-stg:preview:bull:events:id',
      'om-stg:preview:cache:y',
      'om-stg:preview:rl:login:ip',
      'om-prod:bull:events:id',
      'bull:events:id',
    ])
    expect(await resetRedisForReinstall(redis, { REDIS_KEY_PREFIX: 'om-stg' })).toEqual({
      kind: 'prefix-cleared',
      prefix: 'om-stg',
      deletedKeys: 10,
    })
    expect(redis.flushed).toBe(false)
    expect([...redis.store].sort()).toEqual([
      'bull:events:id',
      'om-prod:bull:events:id',
      'om-stg:preview:bull:events:id',
      'om-stg:preview:cache:y',
      'om-stg:preview:rl:login:ip',
    ])
  })

  it('supports colon-delimited nested REDIS_KEY_PREFIX values and custom rate-limit/collab prefixes', async () => {
    const redis = createFakeRedis([
      'om-stg:preview:bull:events:id',
      'om-stg:preview:limits:login',
      'om-stg:preview:limits:auth:1',
      'om-stg:preview:custom:collab:doc-1',
      'om-stg:preview:rl:ignored',
      'om-stg:bull:events:id',
    ])
    expect(
      await resetRedisForReinstall(redis, {
        REDIS_KEY_PREFIX: 'om-stg:preview',
        RATE_LIMIT_KEY_PREFIX: 'limits',
        DOCUMENTS_COLLAB_REDIS_PREFIX: 'custom:collab:',
      }),
    ).toEqual({
      kind: 'prefix-cleared',
      prefix: 'om-stg:preview',
      deletedKeys: 4,
    })
    expect([...redis.store].sort()).toEqual([
      'om-stg:bull:events:id',
      'om-stg:preview:rl:ignored',
    ])
  })

  it('refuses a REDIS_KEY_PREFIX whose nested segment is a reserved root, so a child namespace cannot overlap the parent roots', async () => {
    const redis = createFakeRedis(['om-stg:bull:events:id'])
    await expect(resetRedisForReinstall(redis, { REDIS_KEY_PREFIX: 'om-stg:bull' })).rejects.toThrow(/REDIS_KEY_PREFIX must/)
    expect([...redis.store]).toEqual(['om-stg:bull:events:id'])
  })

  it('skips the rate-limit scan when RATE_LIMIT_KEY_PREFIX is explicitly empty and deduplicates repeated scan keys', async () => {
    const scannedPatterns: string[] = []
    const unlinkedKeys: string[] = []
    const store = new Set([
      'om-stg:cache:dup',
      'om-stg:rl:keep-me',
      'om-stg:preview:cache:keep-me',
    ])
    const redis: ReinstallRedisClient = {
      flushall: async () => {},
      scan: async (_cursor, _match, pattern) => {
        scannedPatterns.push(pattern)
        if (pattern === 'om-stg:cache:*') {
          return ['0', ['om-stg:cache:dup', 'om-stg:cache:dup']]
        }
        const prefix = pattern.slice(0, -1)
        return ['0', [...store].filter((key) => key.startsWith(prefix))]
      },
      unlink: async (...keys) => {
        unlinkedKeys.push(...keys)
        for (const key of keys) store.delete(key)
        return keys.length
      },
    }

    const result = await resetRedisForReinstall(redis, {
      REDIS_KEY_PREFIX: 'om-stg',
      RATE_LIMIT_KEY_PREFIX: '',
    })

    expect(result).toEqual({ kind: 'prefix-cleared', prefix: 'om-stg', deletedKeys: 1 })
    expect(scannedPatterns).not.toContain('om-stg:*')
    expect(scannedPatterns).not.toContain('om-stg::*')
    expect(scannedPatterns).not.toContain('om-stg:rl:*')
    expect(unlinkedKeys).toEqual(['om-stg:cache:dup'])
    expect([...store].sort()).toEqual(['om-stg:preview:cache:keep-me', 'om-stg:rl:keep-me'])
  })
})
