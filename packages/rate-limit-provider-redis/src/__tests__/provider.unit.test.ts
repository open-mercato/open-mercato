import {
  REDIS_RATE_LIMIT_PROVIDER_ID,
  RateLimiterRedis,
  createRedisRateLimitStore,
  createRedisRateLimiter,
  parseSimpleRedisUrl,
  redisRateLimitProvider,
  redisRateLimitProviderRegistration,
} from '../index'

describe('@open-mercato/rate-limit-provider-redis', () => {
  it('parses redis and rediss URLs cleanly and validates settings', () => {
    expect(parseSimpleRedisUrl('redis://localhost:6380/2')).toEqual({
      host: 'localhost',
      port: 6380,
      db: 2,
    })
    expect(parseSimpleRedisUrl('rediss://user:pass@redis.internal:6379')).toMatchObject({
      host: 'redis.internal',
      port: 6379,
      username: 'user',
      password: 'pass',
      tls: {},
    })
    expect(redisRateLimitProvider.redact({ url: 'redis://:secret@host:6379' })).toEqual({
      url: '[redacted]',
      keyPrefix: 'namespace',
    })
    expect(redisRateLimitProvider.settings.safeParse({ url: 'redis://localhost:6379' }).success).toBe(true)
    expect(redisRateLimitProvider.settings.safeParse({ url: 'rediss://redis.internal:6379' }).success).toBe(true)
    expect(redisRateLimitProvider.settings.safeParse({ url: 'https://not-redis.example.com' }).success).toBe(false)
    expect(redisRateLimitProvider.settings.safeParse({ url: 'not-a-url' }).success).toBe(false)
  })

  it('constructs RateLimiterRedis, deletes cross-replica buckets directly via del(), and exposes healthcheck/close', async () => {
    const disconnect = jest.fn()
    const ping = jest.fn().mockResolvedValue('PONG')
    const del = jest.fn().mockResolvedValue(1)
    const client = { disconnect, ping, del }

    const limiter = createRedisRateLimiter({
      storeClient: client,
      keyPrefix: 'rl',
      points: 5,
      duration: 60,
      rejectIfRedisNotReady: true,
    })
    expect(limiter).toBeInstanceOf(RateLimiterRedis)

    const store = createRedisRateLimitStore({ storeClient: client, keyPrefix: 'ns:rl' })
    // Deleting on a fresh replica (before any local consume populated limiters) must still delete in Redis
    await store.delete('opaque-bucket-key')
    expect(del).toHaveBeenCalledWith('ns:rl:opaque-bucket-key')

    expect(await store.healthcheck()).toMatchObject({ ok: true, detail: 'redis' })
    await store.close()
    expect(disconnect).toHaveBeenCalledTimes(1)

    const reg = redisRateLimitProviderRegistration()
    expect(reg.id).toBe(REDIS_RATE_LIMIT_PROVIDER_ID)
    expect(await reg.load()).toBe(redisRateLimitProvider)
    expect(redisRateLimitProvider.capability()).toEqual({ placement: 'shared' })
  })
})
