import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import * as rateLimitConfig from '@open-mercato/shared/lib/ratelimit/config'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import {
  CHECKOUT_CUSTOM_EMAIL_TEXT_BUDGET_DEFAULTS,
  consumeCustomEmailTextBudget,
} from '../customEmailTextBudget'

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ on: jest.fn(), disconnect: jest.fn() })),
}))

describe('checkout custom email text budget', () => {
  const scope = { tenantId: 'tenant-1' }
  const savedEnv = {
    points: process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS,
    duration: process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION,
    blockDuration: process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION,
  }

  function containerFor(service: Pick<RateLimiterService, 'consume'> & { sharedEnabled?: boolean }) {
    return { resolve: <T,>() => service as T }
  }

  function createLimiter() {
    return new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
  }

  afterEach(() => {
    jest.restoreAllMocks()
    if (savedEnv.points === undefined) delete process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS
    else process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS = savedEnv.points
    if (savedEnv.duration === undefined) delete process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION
    else process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION = savedEnv.duration
    if (savedEnv.blockDuration === undefined) delete process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION
    else process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION = savedEnv.blockDuration
  })

  it('allows up to the default daily tenant budget and blocks further custom text while isolating other tenants', async () => {
    const container = containerFor(createLimiter())
    for (let attempt = 0; attempt < CHECKOUT_CUSTOM_EMAIL_TEXT_BUDGET_DEFAULTS.points; attempt += 1) {
      expect(await consumeCustomEmailTextBudget(container, scope)).toBe(true)
    }
    expect(await consumeCustomEmailTextBudget(container, scope)).toBe(false)
    expect(await consumeCustomEmailTextBudget(container, { tenantId: 'tenant-2' })).toBe(true)
  })

  it('honors RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS including zero', async () => {
    const container = containerFor(createLimiter())
    process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS = '2'
    expect(await consumeCustomEmailTextBudget(container, scope)).toBe(true)
    expect(await consumeCustomEmailTextBudget(container, scope)).toBe(true)
    expect(await consumeCustomEmailTextBudget(container, scope)).toBe(false)

    process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS = '0'
    expect(await consumeCustomEmailTextBudget(container, { tenantId: 'tenant-zero' })).toBe(false)
  })

  it('fails closed on custom text during Redis outages without using the in-memory insurance fallback', async () => {
    const config = { enabled: true, strategy: 'redis' as const, redisUrl: 'redis://localhost:6379', keyPrefix: 'test', trustProxyDepth: 0 }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    const service = new RateLimiterService(config)
    await service.initialize()
    const memoryConsume = jest.spyOn(RateLimiterMemory.prototype, 'consume')
    try {
      const unprotected = await service.consume('control', { points: 3, duration: 3600, keyPrefix: 'unprotected-control' })
      expect(unprotected.allowed).toBe(true)
      expect(unprotected.degraded).toBeFalsy()
      expect(memoryConsume).toHaveBeenCalledTimes(1)
      memoryConsume.mockClear()

      expect(await consumeCustomEmailTextBudget(containerFor(service), scope)).toBe(false)
      expect(memoryConsume).not.toHaveBeenCalled()
    } finally {
      await service.destroy()
    }
  })

  it('fails closed on custom text when Redis strategy has no shared storage configured', async () => {
    const config = { enabled: true, strategy: 'redis' as const, keyPrefix: 'test', trustProxyDepth: 0 }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    expect(await consumeCustomEmailTextBudget(containerFor(new RateLimiterService(config)), scope)).toBe(false)
  })

  it('honors an explicitly disabled global limiter even when strategy is Redis or points is zero', async () => {
    const config = { enabled: false, strategy: 'redis' as const, keyPrefix: 'test', trustProxyDepth: 0 }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    expect(await consumeCustomEmailTextBudget(containerFor(new RateLimiterService(config)), scope)).toBe(true)

    process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS = '0'
    expect(await consumeCustomEmailTextBudget(containerFor(new RateLimiterService(config)), scope)).toBe(true)
  })

  it('requires shared enforcement for an explicitly selected shared provider even when legacy strategy is memory', async () => {
    const config = {
      enabled: true,
      strategy: 'memory' as const,
      providerId: 'postgres',
      keyPrefix: 'test',
      trustProxyDepth: 0,
    }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    const failingStore = {
      consume: jest.fn().mockRejectedValue(new Error('provider offline')),
      get: jest.fn().mockResolvedValue(null),
      delete: jest.fn().mockResolvedValue(undefined),
      penalty: jest.fn().mockRejectedValue(new Error('provider offline')),
      reward: jest.fn().mockRejectedValue(new Error('provider offline')),
      block: jest.fn().mockRejectedValue(new Error('provider offline')),
      healthcheck: jest.fn().mockResolvedValue({ ok: false }),
      close: jest.fn().mockResolvedValue(undefined),
    }
    const service = new RateLimiterService(config, {
      store: failingStore,
      providerId: 'postgres',
      placement: 'shared',
    })
    const memoryConsume = jest.spyOn(RateLimiterMemory.prototype, 'consume')
    try {
      expect(await consumeCustomEmailTextBudget(containerFor(service), scope)).toBe(false)
      expect(failingStore.consume).toHaveBeenCalledTimes(1)
      expect(memoryConsume).not.toHaveBeenCalled()
    } finally {
      await service.destroy()
    }
  })

  it('honors an explicitly selected local provider even when legacy strategy is Redis', async () => {
    const config = {
      enabled: true,
      strategy: 'redis' as const,
      providerId: 'custom-memory',
      keyPrefix: 'test',
      trustProxyDepth: 0,
    }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    const localStore = {
      consume: jest.fn().mockResolvedValue({
        allowed: true,
        remainingPoints: 19,
        msBeforeNext: 86400_000,
        consumedPoints: 1,
      }),
      get: jest.fn().mockResolvedValue(null),
      delete: jest.fn().mockResolvedValue(undefined),
      penalty: jest.fn().mockResolvedValue({
        allowed: true,
        remainingPoints: 19,
        msBeforeNext: 86400_000,
        consumedPoints: 1,
      }),
      reward: jest.fn().mockResolvedValue({
        allowed: true,
        remainingPoints: 20,
        msBeforeNext: 86400_000,
        consumedPoints: 0,
      }),
      block: jest.fn().mockResolvedValue(undefined),
      healthcheck: jest.fn().mockResolvedValue({ ok: true }),
      close: jest.fn().mockResolvedValue(undefined),
    }
    const service = new RateLimiterService(config, {
      store: localStore,
      providerId: 'custom-memory',
      placement: 'local',
    })
    try {
      expect(await consumeCustomEmailTextBudget(containerFor(service), scope)).toBe(true)
      expect(localStore.consume).toHaveBeenCalledTimes(1)
    } finally {
      await service.destroy()
    }
  })

  it('fails closed on custom text when rateLimiterService is missing, degraded, or throws', async () => {
    expect(await consumeCustomEmailTextBudget({
      hasRegistration: () => false,
      resolve: () => { throw new Error('should not resolve') },
    }, scope)).toBe(false)

    expect(await consumeCustomEmailTextBudget({
      resolve: () => { throw new Error('missing rateLimiterService') },
    }, scope)).toBe(false)

    expect(await consumeCustomEmailTextBudget(
      containerFor({ consume: jest.fn().mockResolvedValue({ allowed: true, degraded: true }) }),
      scope,
    )).toBe(false)

    expect(await consumeCustomEmailTextBudget(
      containerFor({ consume: jest.fn().mockRejectedValue(new Error('offline')) }),
      scope,
    )).toBe(false)
  })
})
