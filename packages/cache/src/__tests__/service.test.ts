import {
  createCacheService,
  CacheService,
  purgeConfiguredCachePatternsAcrossTenantScopes,
} from '../service'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_JSON_FILE_CACHE_PATH, DEFAULT_SQLITE_CACHE_PATH } from '../defaults'
import type { CacheServiceOptions, CacheStrategy } from '../types'
import { runWithCacheTenant } from '../tenantContext'
import { CacheDependencyUnavailableError } from '../errors'
import { purgeCrudCacheSegment } from '@open-mercato/shared/lib/crud/cache-stats'
import * as memoryStrategyModule from '@open-mercato/cache-provider-memory'
import * as sqliteStrategyModule from '@open-mercato/cache-provider-sqlite'
import * as redisStrategyModule from '@open-mercato/cache-provider-redis-legacy'
import * as jsonFileStrategyModule from '@open-mercato/cache-provider-jsonfile'

describe('Cache Service', () => {
  afterEach(() => {
    delete process.env.CACHE_SQLITE_PATH
    fs.rmSync(path.resolve('.mercato/cache'), { recursive: true, force: true })
  })

  describe('Strategy selection', () => {
    it('should default to memory strategy', async () => {
      const cache = createCacheService()
      await cache.set('test', 'value')
      const value = await cache.get('test')
      expect(value).toBe('value')
    })

    it('should use memory strategy when specified', async () => {
      const cache = createCacheService({ strategy: 'memory' })
      await cache.set('test', 'value')
      const value = await cache.get('test')
      expect(value).toBe('value')
    })

    it('should use jsonfile strategy when specified', async () => {
      const cache = createCacheService({ 
        strategy: 'jsonfile',
        jsonFilePath: '.test-cache.json'
      })
      
      await cache.set('test', 'value')
      const value = await cache.get('test')
      expect(value).toBe('value')
      
      await cache.clear()
    })

    it('should respect defaultTtl option', async () => {
      const initialTime = 1_000_000
      const now = jest.spyOn(Date, 'now').mockReturnValue(initialTime)
      const cache = createCacheService({ 
        strategy: 'memory',
        defaultTtl: 100
      })

      try {
        await cache.set('test', 'value') // Should use default TTL
        expect(await cache.get('test')).toBe('value')

        now.mockReturnValue(initialTime + 101)
        expect(await cache.get('test')).toBeNull()
      } finally {
        now.mockRestore()
      }
    })

    it('should keep file-backed cache defaults under .mercato', async () => {
      expect(DEFAULT_SQLITE_CACHE_PATH).toBe('.mercato/cache/cache.db')
      expect(DEFAULT_JSON_FILE_CACHE_PATH).toBe('.mercato/cache/cache.json')
    })
  })

  describe('CacheService class', () => {
    let cache: CacheService

    beforeEach(() => {
      cache = new CacheService({ strategy: 'memory' })
    })

    it('should set and get values', async () => {
      await cache.set('key', 'value')
      const value = await cache.get('key')
      expect(value).toBe('value')
    })

    it('should support tags', async () => {
      await cache.set('user:1', { name: 'John' }, { tags: ['users'] })
      await cache.set('user:2', { name: 'Jane' }, { tags: ['users'] })
      
      const deleted = await cache.deleteByTags(['users'])
      expect(deleted).toBe(2)
    })

    it('should support all cache operations', async () => {
      await cache.set('key1', 'value1')
      await cache.set('key2', 'value2')
      
      expect(await cache.has('key1')).toBe(true)
      expect(await cache.has('nonexistent')).toBe(false)
      
      const keys = await cache.keys()
      expect(keys).toHaveLength(2)
      
      const stats = await cache.stats()
      expect(stats.size).toBe(2)
      
      const deleted = await cache.delete('key1')
      expect(deleted).toBe(true)
      
      const cleared = await cache.clear()
      expect(cleared).toBe(1)
    })

    it('should support cleanup', async () => {
      await cache.set('key1', 'value1', { ttl: 50 })
      await new Promise((resolve) => setTimeout(resolve, 100))
      
      const removed = await cache.cleanup()
      expect(removed).toBeGreaterThanOrEqual(0)
    })

    it('should support close', async () => {
      await cache.close()
      // Should not throw
    })
  })

  describe('Complex scenarios', () => {
    it('does not allocate a throwaway cache for cross-process memory maintenance', async () => {
      const createMemorySpy = jest.spyOn(memoryStrategyModule, 'createMemoryStrategy')
      await expect(
        purgeConfiguredCachePatternsAcrossTenantScopes(['nav:*'], { strategy: 'memory' }),
      ).resolves.toBe(0)
      expect(createMemorySpy).not.toHaveBeenCalled()
      createMemorySpy.mockRestore()
    })

    it('purges matching logical keys across tenant scopes without a tenant database', async () => {
      const root = fs.mkdtempSync(path.join(process.cwd(), '.cache-maintenance-'))
      const jsonFilePath = path.join(root, 'cache.json')
      const options = { strategy: 'jsonfile' as const, jsonFilePath }
      try {
        const cache = createCacheService(options)
        await runWithCacheTenant(null, async () => {
          await cache.set('nav:sidebar:global', 'global', { tags: ['nav'] })
        })
        await runWithCacheTenant('tenant-a', async () => {
          await cache.set('nav:sidebar:tenant-a', 'tenant-a', { tags: ['nav'] })
          await cache.set('crud|auth|GET|/api/auth/admin/nav|user-a', 'admin', { tags: ['auth'] })
          await cache.set('crud|auth|GET|/api/auth/admin/naval|user-a', 'not-admin-nav')
          await cache.set('unrelated:key', 'keep', { tags: ['unrelated'] })
        })
        await runWithCacheTenant('tenant-b', async () => {
          await cache.set('crud|customer_accounts|GET|/api/customer_accounts/portal/nav|user-b', 'portal')
        })
        await cache.close?.()

        const deleted = await purgeConfiguredCachePatternsAcrossTenantScopes(
          ['nav:*', 'crud|*|*|*/admin/nav|*', 'crud|*|*|*/portal/nav|*'],
          options,
        )

        expect(deleted).toBe(4)
        const verificationCache = createCacheService(options)
        await runWithCacheTenant(null, async () => {
          expect(await verificationCache.get('nav:sidebar:global')).toBeNull()
        })
        await runWithCacheTenant('tenant-a', async () => {
          expect(await verificationCache.get('nav:sidebar:tenant-a')).toBeNull()
          expect(await verificationCache.get('crud|auth|GET|/api/auth/admin/nav|user-a')).toBeNull()
          expect(await verificationCache.get('crud|auth|GET|/api/auth/admin/naval|user-a')).toBe('not-admin-nav')
          expect(await verificationCache.get('unrelated:key')).toBe('keep')
        })
        await runWithCacheTenant('tenant-b', async () => {
          expect(await verificationCache.get('crud|customer_accounts|GET|/api/customer_accounts/portal/nav|user-b')).toBeNull()
        })
        await verificationCache.close?.()

        const storage = JSON.parse(fs.readFileSync(jsonFilePath, 'utf8')) as {
          entries: Record<string, unknown>
          tagIndex: Record<string, string[]>
        }
        expect(Object.keys(storage.entries)).toHaveLength(4)
        expect(Object.values(storage.tagIndex).every((keys) => keys.every((key) => key in storage.entries))).toBe(true)
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    })

    it('uses SHA-256 identifiers for scoped storage keys and tags', async () => {
      const root = fs.mkdtempSync(path.join(process.cwd(), '.cache-hash-'))
      const jsonFilePath = path.join(root, 'cache.json')
      try {
        const cache = createCacheService({ strategy: 'jsonfile', jsonFilePath })
        await runWithCacheTenant('tenant-a', async () => {
          await cache.set('customer:user-123', 'value', { tags: ['customer:user-123'] })
        })
        await cache.close?.()

        const storage = JSON.parse(fs.readFileSync(jsonFilePath, 'utf8')) as {
          entries: Record<string, unknown>
          tagIndex: Record<string, string[]>
        }
        expect(Object.keys(storage.entries)).toHaveLength(2)
        expect(Object.keys(storage.entries)).toEqual(expect.arrayContaining([
          expect.stringMatching(/^tenant:tenant-a:key:k:[0-9a-f]{64}$/),
          expect.stringMatching(/^tenant:tenant-a:key:meta:[0-9a-f]{64}$/),
        ]))
        expect(Object.keys(storage.tagIndex)).toEqual(expect.arrayContaining([
          expect.stringMatching(/^tenant:tenant-a:tag:t:[0-9a-f]{64}$/),
        ]))
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    })

    it('should handle concurrent operations', async () => {
      const cache = createCacheService()
      
      const promises = []
      for (let i = 0; i < 100; i++) {
        promises.push(cache.set(`key${i}`, `value${i}`))
      }
      await Promise.all(promises)
      
      const stats = await cache.stats()
      expect(stats.size).toBe(100)
      
      const getPromises = []
      for (let i = 0; i < 100; i++) {
        getPromises.push(cache.get(`key${i}`))
      }
      const values = await Promise.all(getPromises)
      
      values.forEach((value, i) => {
        expect(value).toBe(`value${i}`)
      })
    })

    it('should handle tag-based invalidation with complex tag structure', async () => {
      const cache = createCacheService()
      
      // User cache entries with multiple tags
      await cache.set('user:1:profile', { name: 'John' }, { 
        tags: ['users', 'user:1', 'profiles', 'org:1'] 
      })
      await cache.set('user:1:settings', { theme: 'dark' }, { 
        tags: ['users', 'user:1', 'settings', 'org:1'] 
      })
      await cache.set('user:2:profile', { name: 'Jane' }, { 
        tags: ['users', 'user:2', 'profiles', 'org:1'] 
      })
      await cache.set('user:3:profile', { name: 'Bob' }, { 
        tags: ['users', 'user:3', 'profiles', 'org:2'] 
      })
      
      // Invalidate all user:1 cache
      const deleted = await cache.deleteByTags(['user:1'])
      expect(deleted).toBe(2)
      expect(await cache.get('user:1:profile')).toBeNull()
      expect(await cache.get('user:1:settings')).toBeNull()
      expect(await cache.get('user:2:profile')).not.toBeNull()
      
      // Invalidate all org:1 cache
      const deleted2 = await cache.deleteByTags(['org:1'])
      expect(deleted2).toBe(1) // Only user:2:profile remains
      expect(await cache.get('user:2:profile')).toBeNull()
      expect(await cache.get('user:3:profile')).not.toBeNull()
    })

    it('should handle rapid TTL expirations', async () => {
      const cache = createCacheService()
      
      // Create many entries with short TTL
      for (let i = 0; i < 50; i++) {
        await cache.set(`temp:${i}`, `value${i}`, { ttl: 50 })
      }
      
      // Create some permanent entries
      for (let i = 0; i < 10; i++) {
        await cache.set(`perm:${i}`, `value${i}`)
      }
      
      let stats = await cache.stats()
      expect(stats.size).toBe(60)
      
      await new Promise((resolve) => setTimeout(resolve, 100))
      
      stats = await cache.stats()
      expect(stats.expired).toBe(50)
      
      // Cleanup should remove expired entries
      if (!cache.cleanup) {
        throw new Error('Expected cache strategy to support cleanup in tests')
      }
      const removed = await cache.cleanup()
      expect(removed).toBe(50)
      
      stats = await cache.stats()
      expect(stats.size).toBe(10)
      expect(stats.expired).toBe(0)
    })
  })

  describe('Memory bound env resolution (CACHE_MEMORY_MAX_ENTRIES)', () => {
    afterEach(() => {
      delete process.env.CACHE_MEMORY_MAX_ENTRIES
    })

    it('bounds a memory-backed service when the env var is set', async () => {
      process.env.CACHE_MEMORY_MAX_ENTRIES = '10'
      const cache = createCacheService({ strategy: 'memory' })

      for (let index = 0; index < 30; index += 1) {
        await cache.set(`key:${index}`, index)
      }

      const stats = await cache.stats()
      expect(stats.size).toBe(10)
      expect(stats.evictions).toBe(20)
    })

    it('ignores an invalid env value and stays unbounded by default', async () => {
      process.env.CACHE_MEMORY_MAX_ENTRIES = 'not-a-number'
      const cache = createCacheService({ strategy: 'memory' })

      for (let index = 0; index < 30; index += 1) {
        await cache.set(`key:${index}`, index)
      }

      const stats = await cache.stats()
      // Invalid value parses to NaN, is discarded, and the default cap (50k)
      // leaves all 30 entries resident with no evictions.
      expect(stats.size).toBe(30)
      expect(stats.evictions).toBe(0)
    })
  })
})

describe('Memory cache service invalidation', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each([3, 4])('purges retained segment entries within one tenant at capacity %i', async (maxEntries) => {
    const cache = createCacheService({ strategy: 'memory', maxEntries, defaultTtl: 0 })
    const segmentKey = 'widget-data:fixture'

    await cache.set('cold', 'evict')
    await runWithCacheTenant('tenant-a', () => cache.set(segmentKey, 'tenant-a'))
    await runWithCacheTenant('tenant-b', () => cache.set(segmentKey, 'tenant-b'))
    for (let index = 3; index < maxEntries; index += 1) {
      await cache.set(`filler:${index}`, index)
    }

    await runWithCacheTenant('tenant-a', async () => {
      await expect(cache.get(segmentKey)).resolves.toBe('tenant-a')
      await cache.set('unrelated', true)
      await expect(cache.keys('widget-data:*')).resolves.toEqual([segmentKey])
      await expect(cache.stats()).resolves.toMatchObject({ size: 2, expired: 0, evictions: 1 })
      await expect(purgeCrudCacheSegment(cache, 'widget-data')).resolves.toEqual({ deleted: 1, keys: [segmentKey] })
      await expect(cache.get(segmentKey)).resolves.toBeNull()
      await expect(cache.get('unrelated')).resolves.toBe(true)
    })
    await runWithCacheTenant('tenant-b', async () => {
      await expect(cache.get(segmentKey)).resolves.toBe('tenant-b')
    })
    await expect(cache.get('cold')).resolves.toBeNull()
  })

  it('evicts whole entries in read order and counts each tagged deletion once', async () => {
    const cache = createCacheService({ strategy: 'memory', maxEntries: 2, defaultTtl: 0 })
    await cache.set('hot', 'keep', { tags: ['first', 'second'] })
    await cache.set('cold', 'evict', { tags: ['first'] })
    await expect(cache.get('hot')).resolves.toBe('keep')
    await cache.set('new', 'keep', { tags: ['second'] })

    await expect(cache.get('cold')).resolves.toBeNull()
    await expect(cache.keys()).resolves.toEqual(['hot', 'new'])
    await expect(cache.deleteByTags(['first', 'second'])).resolves.toBe(2)
    await expect(cache.stats()).resolves.toMatchObject({ size: 0, expired: 0, evictions: 1 })
  })

  it.each(['keys', 'stats'] as const)('preserves shared eviction order after a tenant %s scan', async (scan) => {
    const cache = createCacheService({ strategy: 'memory', maxEntries: 2, defaultTtl: 0 })
    await runWithCacheTenant('tenant-a', () => cache.set('cold', 'evict'))
    await runWithCacheTenant('tenant-b', () => cache.set('hot', 'retain'))
    await runWithCacheTenant('tenant-b', () => expect(cache.get('hot')).resolves.toBe('retain'))

    await runWithCacheTenant('tenant-a', async () => {
      await cache[scan]()
    })
    await cache.set('new', 'retain')

    await runWithCacheTenant('tenant-a', () => expect(cache.get('cold')).resolves.toBeNull())
    await runWithCacheTenant('tenant-b', () => expect(cache.get('hot')).resolves.toBe('retain'))
  })

  it('counts and removes logical expirations with the default TTL and per-entry overrides', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000)
    const cache = createCacheService({ strategy: 'memory', maxEntries: 3, defaultTtl: 50 })
    await cache.set('default', 'retained while expired')
    await cache.set('short', true, { ttl: 10 })
    await cache.set('no-expiry', false, { ttl: 0 })

    now.mockReturnValue(1_011)
    await expect(cache.stats()).resolves.toMatchObject({ size: 3, expired: 1 })
    await expect(cache.get('short')).resolves.toBeNull()
    now.mockReturnValue(1_051)
    await expect(cache.get('default', { returnExpired: true })).resolves.toBe('retained while expired')
    await expect(cache.stats()).resolves.toMatchObject({ size: 2, expired: 1 })
    await expect(cache.cleanup?.()).resolves.toBe(1)
    await expect(cache.get('no-expiry')).resolves.toBe(false)
    await expect(cache.stats()).resolves.toMatchObject({ size: 1, expired: 0 })
  })

  it('keeps enumeration and deletion coherent in the memory dependency fallback', async () => {
    const base = memoryStrategyModule.createMemoryStrategy()
    jest.spyOn(base, 'set').mockRejectedValue(new CacheDependencyUnavailableError('sqlite', 'fixture'))
    jest.spyOn(sqliteStrategyModule, 'createSqliteStrategy').mockReturnValue(base)
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    const cache = createCacheService({ strategy: 'sqlite', maxEntries: 1, defaultTtl: 0 })
    const segmentKey = 'widget-data:fixture'

    await cache.set('old', 'evict')
    await cache.set(segmentKey, 'retained')
    await expect(cache.get('old')).resolves.toBeNull()
    await expect(cache.get(segmentKey)).resolves.toBe('retained')
    await expect(purgeCrudCacheSegment(cache, 'widget-data')).resolves.toEqual({ deleted: 1, keys: [segmentKey] })
    await expect(cache.get(segmentKey)).resolves.toBeNull()
  })
})

describe('Cache Service stats() counter gating', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  const createFakeStrategy = (stats: CacheStrategy['stats']): CacheStrategy => ({
    get: jest.fn(async () => null),
    set: jest.fn(async () => {}),
    has: jest.fn(async () => false),
    delete: jest.fn(async () => false),
    deleteByTags: jest.fn(async () => 0),
    clear: jest.fn(async () => 0),
    keys: jest.fn(async () => []),
    stats,
  })

  it('skips the extra base.stats() call for non-memory backends', async () => {
    const baseStats = jest.fn(async () => ({ size: 5, expired: 1 }))
    jest
      .spyOn(sqliteStrategyModule, 'createSqliteStrategy')
      .mockReturnValue(createFakeStrategy(baseStats))

    const cache = createCacheService({ strategy: 'sqlite' })
    const stats = await cache.stats()

    // The cold-path counter harvest is gated to memory-backed strategies, so a
    // redis/sqlite/jsonfile backend never incurs the extra base.stats() round-trip.
    expect(baseStats).not.toHaveBeenCalled()
    expect(stats).toEqual({ size: 0, expired: 0 })
    expect(stats.evictions).toBeUndefined()
    expect(stats.sweeps).toBeUndefined()
    expect(stats.lastSweepReclaimed).toBeUndefined()
  })

  it('still harvests bound counters via base.stats() for the memory backend', async () => {
    const baseStats = jest.fn(async () => ({
      size: 99,
      expired: 99,
      evictions: 7,
      sweeps: 2,
      lastSweepReclaimed: 3,
    }))
    jest
      .spyOn(memoryStrategyModule, 'createMemoryStrategy')
      .mockReturnValue({ ...createFakeStrategy(baseStats), peek: jest.fn(async () => null) })

    const cache = createCacheService({ strategy: 'memory' })
    const stats = await cache.stats()

    // size/expired stay tenant-scoped (computed by the wrapper), while the
    // process-global counters come from a single base.stats() call.
    expect(baseStats).toHaveBeenCalledTimes(1)
    expect(stats.size).toBe(0)
    expect(stats.expired).toBe(0)
    expect(stats.evictions).toBe(7)
    expect(stats.sweeps).toBe(2)
    expect(stats.lastSweepReclaimed).toBe(3)
  })
})

describe('Cache Service compression resolution (CACHE_COMPRESSION)', () => {
  afterEach(() => {
    delete process.env.CACHE_COMPRESSION
    delete process.env.CACHE_COMPRESSION_MIN_BYTES
    jest.restoreAllMocks()
  })

  const captureSqliteOptions = () => {
    const spy = jest.spyOn(sqliteStrategyModule, 'createSqliteStrategy')
    spy.mockImplementation((_path, options) => {
      return memoryStrategyModule.createMemoryStrategy({ defaultTtl: options?.defaultTtl })
    })
    return spy
  }

  it('passes the env compression settings to persistent strategies', () => {
    process.env.CACHE_COMPRESSION = 'zstd'
    process.env.CACHE_COMPRESSION_MIN_BYTES = '2048'
    const spy = captureSqliteOptions()

    createCacheService({ strategy: 'sqlite' })

    expect(spy.mock.calls[0][1]).toMatchObject({ compression: 'zstd', compressionMinBytes: 2048 })
  })

  it('lets explicit options override the env', () => {
    process.env.CACHE_COMPRESSION = 'zstd'
    const spy = captureSqliteOptions()

    createCacheService({ strategy: 'sqlite', compression: 'gzip', compressionMinBytes: 512 })

    expect(spy.mock.calls[0][1]).toMatchObject({ compression: 'gzip', compressionMinBytes: 512 })
  })

  it('keeps compression off for an unknown env value and warns', () => {
    process.env.CACHE_COMPRESSION = 'lz4-service-test'
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const spy = captureSqliteOptions()

    createCacheService({ strategy: 'sqlite' })

    expect(spy.mock.calls[0][1]).toMatchObject({ compression: 'off' })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('lz4-service-test'))
  })

  it('defaults to off with no env and no options', () => {
    const spy = captureSqliteOptions()

    createCacheService({ strategy: 'sqlite' })

    expect(spy.mock.calls[0][1]).toMatchObject({ compression: 'off', compressionMinBytes: undefined })
  })
})

describe('Cache Service stock selection characterization', () => {
  const originalStrategy = process.env.CACHE_STRATEGY
  const createRealMemoryStrategy = memoryStrategyModule.createMemoryStrategy

  afterEach(() => {
    if (originalStrategy === undefined) delete process.env.CACHE_STRATEGY
    else process.env.CACHE_STRATEGY = originalStrategy
    jest.restoreAllMocks()
  })

  const spyOnStockFactories = () => {
    const memory = jest.spyOn(memoryStrategyModule, 'createMemoryStrategy')
    const sqlite = jest
      .spyOn(sqliteStrategyModule, 'createSqliteStrategy')
      .mockImplementation(() => createRealMemoryStrategy())
    const redis = jest
      .spyOn(redisStrategyModule, 'createRedisStrategy')
      .mockImplementation(() => createRealMemoryStrategy())
    const jsonfile = jest
      .spyOn(jsonFileStrategyModule, 'createJsonFileStrategy')
      .mockImplementation(() => createRealMemoryStrategy())
    return { memory, sqlite, redis, jsonfile }
  }

  it('falls back to the memory strategy for an unknown CACHE_STRATEGY value', async () => {
    process.env.CACHE_STRATEGY = 'memcached-characterization'
    const factories = spyOnStockFactories()

    const cache = createCacheService()
    await cache.set('unknown-strategy', 'value')

    expect(factories.memory).toHaveBeenCalledTimes(1)
    expect(factories.sqlite).not.toHaveBeenCalled()
    expect(factories.redis).not.toHaveBeenCalled()
    expect(factories.jsonfile).not.toHaveBeenCalled()
    await expect(cache.get('unknown-strategy')).resolves.toBe('value')
  })

  it.each(['constructor', '__proto__'])('keeps the memory fallback for an unknown JS strategy %s', async (strategy) => {
    const cache = createCacheService({ strategy: strategy as CacheServiceOptions['strategy'] })
    await cache.set('unknown-strategy', 'value')
    await expect(cache.get('unknown-strategy')).resolves.toBe('value')
  })

  it('lets an explicit options.strategy win over CACHE_STRATEGY', () => {
    process.env.CACHE_STRATEGY = 'sqlite'
    const factories = spyOnStockFactories()

    createCacheService({ strategy: 'memory' })

    expect(factories.memory).toHaveBeenCalledTimes(1)
    expect(factories.sqlite).not.toHaveBeenCalled()
  })

  it('uses CACHE_STRATEGY when no explicit strategy is passed', () => {
    process.env.CACHE_STRATEGY = 'redis'
    const factories = spyOnStockFactories()

    createCacheService()

    expect(factories.redis).toHaveBeenCalledTimes(1)
    expect(factories.memory).not.toHaveBeenCalled()
  })

  it('returns 0 and constructs no strategy when purging an env-default memory cache', async () => {
    delete process.env.CACHE_STRATEGY
    const factories = spyOnStockFactories()

    await expect(purgeConfiguredCachePatternsAcrossTenantScopes(['nav:*'])).resolves.toBe(0)

    expect(factories.memory).not.toHaveBeenCalled()
    expect(factories.sqlite).not.toHaveBeenCalled()
    expect(factories.redis).not.toHaveBeenCalled()
    expect(factories.jsonfile).not.toHaveBeenCalled()
  })

  it('returns 0 and constructs no strategy when purging with an unknown CACHE_STRATEGY', async () => {
    process.env.CACHE_STRATEGY = 'memcached-characterization'
    const factories = spyOnStockFactories()

    await expect(purgeConfiguredCachePatternsAcrossTenantScopes(['nav:*'])).resolves.toBe(0)

    expect(factories.memory).not.toHaveBeenCalled()
    expect(factories.sqlite).not.toHaveBeenCalled()
    expect(factories.redis).not.toHaveBeenCalled()
    expect(factories.jsonfile).not.toHaveBeenCalled()
  })
})
