import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import * as rateLimitConfig from '@open-mercato/shared/lib/ratelimit/config'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import { consumeStartEmailBudget } from '../startEmailBudget'

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ on: jest.fn(), disconnect: jest.fn() })),
}))

describe('checkout start email budgets', () => {
  const scope = { email: 'Buyer@Example.com', linkId: 'link-1', tenantId: 'tenant-1', organizationId: 'org-1' }

  function containerFor(service: Pick<RateLimiterService, 'consume'>) {
    return { resolve: <T,>() => service as T }
  }

  function createLimiter() {
    return new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
  }

  afterEach(() => jest.restoreAllMocks())

  it('rejects Redis outages instead of allowing the underlying in-memory insurance fallback', async () => {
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

      await expect(consumeStartEmailBudget(containerFor(service), scope)).rejects.toThrow('budget is unavailable')
      expect(memoryConsume).not.toHaveBeenCalled()
    } finally {
      await service.destroy()
    }
  })

  it('rejects a Redis configuration without shared storage instead of falling back to memory', async () => {
    const config = { enabled: true, strategy: 'redis' as const, keyPrefix: 'test', trustProxyDepth: 0 }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    await expect(consumeStartEmailBudget(containerFor(new RateLimiterService(config)), scope)).rejects.toThrow('budget is unavailable')
  })

  it('honors an explicitly disabled global limiter even when the configured strategy is Redis', async () => {
    const config = { enabled: false, strategy: 'redis' as const, keyPrefix: 'test', trustProxyDepth: 0 }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    expect(await consumeStartEmailBudget(containerFor(new RateLimiterService(config)), scope)).toBe(true)
  })

  it('requires shared enforcement for an explicitly selected shared rate-limit provider even when legacy strategy is memory', async () => {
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
      await expect(consumeStartEmailBudget(containerFor(service), scope)).rejects.toThrow('budget is unavailable')
      expect(failingStore.consume).toHaveBeenCalledTimes(1)
      expect(memoryConsume).not.toHaveBeenCalled()
    } finally {
      await service.destroy()
    }
  })

  it('honors an explicitly selected local rate-limit provider even when legacy strategy is Redis', async () => {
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
        remainingPoints: 2,
        msBeforeNext: 3600_000,
        consumedPoints: 1,
      }),
      get: jest.fn().mockResolvedValue(null),
      delete: jest.fn().mockResolvedValue(undefined),
      penalty: jest.fn().mockResolvedValue({
        allowed: true,
        remainingPoints: 2,
        msBeforeNext: 3600_000,
        consumedPoints: 1,
      }),
      reward: jest.fn().mockResolvedValue({
        allowed: true,
        remainingPoints: 3,
        msBeforeNext: 3600_000,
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
      expect(await consumeStartEmailBudget(containerFor(service), scope)).toBe(true)
      expect(localStore.consume).toHaveBeenCalledTimes(2)
    } finally {
      await service.destroy()
    }
  })

  it('limits a normalized recipient across links and isolates tenant and organization budgets', async () => {
    const container = containerFor(createLimiter())
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await consumeStartEmailBudget(container, { ...scope, linkId: `link-${attempt}` })).toBe(true)
    }
    expect(await consumeStartEmailBudget(container, { ...scope, email: ' buyer@example.com ', linkId: 'link-4' })).toBe(false)
    expect(await consumeStartEmailBudget(container, { ...scope, tenantId: 'tenant-2' })).toBe(true)
    expect(await consumeStartEmailBudget(container, { ...scope, organizationId: 'org-2' })).toBe(true)
  })

  it('limits a link across different recipients and allows another link', async () => {
    const container = containerFor(createLimiter())
    for (let attempt = 0; attempt < 100; attempt += 1) {
      expect(await consumeStartEmailBudget(container, { ...scope, email: `buyer${attempt}@example.com` })).toBe(true)
    }
    expect(await consumeStartEmailBudget(container, { ...scope, email: 'another@example.com' })).toBe(false)
    expect(await consumeStartEmailBudget(container, { ...scope, email: 'another@example.com', linkId: 'link-2' })).toBe(true)
  })

  it('does not put recipient PII into limiter keys', async () => {
    const consume = jest.fn().mockResolvedValue({ allowed: true })
    await consumeStartEmailBudget(containerFor({ consume }), scope)
    expect(consume.mock.calls[0][0]).toMatch(/^tenant-1:org-1:[a-f0-9]{64}$/)
    expect(JSON.stringify(consume.mock.calls)).not.toContain('example.com')
  })

  it('fails closed when the limiter is degraded or unavailable', async () => {
    await expect(consumeStartEmailBudget(containerFor({ consume: jest.fn().mockResolvedValue({ allowed: true, degraded: true }) }), scope))
      .rejects.toThrow('budget is unavailable')
    await expect(consumeStartEmailBudget(containerFor({ consume: jest.fn().mockRejectedValue(new Error('offline')) }), scope))
      .rejects.toThrow('offline')
  })
})
