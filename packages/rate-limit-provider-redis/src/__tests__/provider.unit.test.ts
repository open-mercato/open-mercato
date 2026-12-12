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
  })

  it('constructs RateLimiterRedis, exposes healthcheck/close, and registers under open-mercato/redis', async () => {
    const disconnect = jest.fn()
    const ping = jest.fn().mockResolvedValue('PONG')
    const client = { disconnect, ping }

    const limiter = createRedisRateLimiter({
      storeClient: client,
      keyPrefix: 'rl',
      points: 5,
      duration: 60,
      rejectIfRedisNotReady: true,
    })
    expect(limiter).toBeInstanceOf(RateLimiterRedis)

    const store = createRedisRateLimitStore({ storeClient: client, keyPrefix: 'ns:rl' })
    expect(await store.healthcheck()).toMatchObject({ ok: true, detail: 'redis' })
    await store.close()
    expect(disconnect).toHaveBeenCalledTimes(1)

    const reg = redisRateLimitProviderRegistration()
    expect(reg.id).toBe(REDIS_RATE_LIMIT_PROVIDER_ID)
    expect(await reg.load()).toBe(redisRateLimitProvider)
    expect(redisRateLimitProvider.capability()).toEqual({ placement: 'shared' })
  })
})
