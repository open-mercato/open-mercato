import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import * as rateLimitConfig from '@open-mercato/shared/lib/ratelimit/config'
import { ERROR_CODE_SHAPE } from '@open-mercato/shared/lib/telemetry/error-code'
import * as telemetryRuntime from '@open-mercato/shared/lib/telemetry/runtime'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import {
  CHECKOUT_CUSTOM_EMAIL_TEXT_BUDGET_DEFAULTS,
  consumeCustomEmailTextBudget,
} from '../customEmailTextBudget'

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ on: jest.fn(), disconnect: jest.fn() })),
}))

const ISOLATED_ENV_KEYS = [
  'RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS',
  'RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION',
  'RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION',
  'RATE_LIMIT_ENABLED',
  'RATE_LIMIT_STRATEGY',
  'OM_RATE_LIMIT_PROVIDER',
  'OM_INTEGRATION_TEST',
] as const

describe('checkout custom email text budget', () => {
  const scope = { tenantId: 'tenant-1' }
  const savedEnv = new Map<string, string | undefined>()

  function containerFor(service: Pick<RateLimiterService, 'consume'> & { sharedEnabled?: boolean }) {
    return { resolve: <T,>() => service as T }
  }

  function createLimiter() {
    return new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
  }

  beforeEach(() => {
    savedEnv.clear()
    for (const key of ISOLATED_ENV_KEYS) {
      savedEnv.set(key, process.env[key])
      delete process.env[key]
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
    for (const key of ISOLATED_ENV_KEYS) {
      const previous = savedEnv.get(key)
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })

  it('allows up to the default daily tenant budget and blocks further custom text while isolating other tenants', async () => {
    const container = containerFor(createLimiter())
    for (let attempt = 0; attempt < CHECKOUT_CUSTOM_EMAIL_TEXT_BUDGET_DEFAULTS.points; attempt += 1) {
      expect(await consumeCustomEmailTextBudget(container, scope)).toBe(true)
    }
    expect(await consumeCustomEmailTextBudget(container, scope)).toBe(false)
    expect(await consumeCustomEmailTextBudget(container, { tenantId: 'tenant-2' })).toBe(true)
  })

  it('rejects empty or whitespace-only tenant IDs', async () => {
    const consume = jest.fn().mockResolvedValue({ allowed: true })
    expect(await consumeCustomEmailTextBudget(containerFor({ consume }), { tenantId: '' })).toBe(false)
    expect(await consumeCustomEmailTextBudget(containerFor({ consume }), { tenantId: '   ' })).toBe(false)
    expect(consume).not.toHaveBeenCalled()
  })

  it('honors RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_{POINTS|DURATION|BLOCK_DURATION} including zero', async () => {
    const container = containerFor(createLimiter())
    process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS = '2'
    expect(await consumeCustomEmailTextBudget(container, scope)).toBe(true)
    expect(await consumeCustomEmailTextBudget(container, scope)).toBe(true)
    expect(await consumeCustomEmailTextBudget(container, scope)).toBe(false)

    process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS = '0'
    expect(await consumeCustomEmailTextBudget(container, { tenantId: 'tenant-zero' })).toBe(false)

    process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS = '5'
    process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION = '1800'
    process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION = '600'
    const consume = jest.fn().mockResolvedValue({ allowed: true })
    expect(await consumeCustomEmailTextBudget(containerFor({ consume }), scope)).toBe(true)
    expect(consume).toHaveBeenCalledWith('tenant-1', expect.objectContaining({
      points: 5,
      duration: 1800,
      blockDuration: 600,
      keyPrefix: 'checkout-custom-email-text',
    }))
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

  it('honors an explicitly disabled global limiter even when strategy is Redis, points is zero, or limiter is missing', async () => {
    const reportSpy = jest.spyOn(telemetryRuntime, 'reportTelemetryError')
    const config = { enabled: false, strategy: 'redis' as const, keyPrefix: 'test', trustProxyDepth: 0 }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    expect(await consumeCustomEmailTextBudget(containerFor(new RateLimiterService(config)), scope)).toBe(true)

    process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS = '0'
    expect(await consumeCustomEmailTextBudget(containerFor(new RateLimiterService(config)), scope)).toBe(true)

    process.env.RATE_LIMIT_ENABLED = 'false'
    process.env.RATE_LIMIT_STRATEGY = 'invalid-unused-strategy'
    expect(await consumeCustomEmailTextBudget({
      hasRegistration: () => false,
      resolve: () => { throw new Error('should not resolve') },
    }, scope)).toBe(true)
    expect(await consumeCustomEmailTextBudget({
      resolve: () => { throw new Error('missing rateLimiterService') },
    }, scope)).toBe(true)
    const registeredConsume = jest.fn().mockResolvedValue({ allowed: false })
    expect(await consumeCustomEmailTextBudget(
      containerFor({ consume: registeredConsume }),
      scope,
    )).toBe(true)
    expect(registeredConsume).not.toHaveBeenCalled()
    expect(reportSpy).not.toHaveBeenCalled()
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

  it('fails closed on custom text and reports compliant telemetry error codes when config, resolve, or consume fails', async () => {
    const reportErrorSpy = jest.spyOn(telemetryRuntime, 'reportTelemetryError')

    process.env.RATE_LIMIT_STRATEGY = 'invalid-strategy'
    const consumeSpy = jest.fn().mockResolvedValue({ allowed: true })
    expect(await consumeCustomEmailTextBudget(containerFor({ consume: consumeSpy }), scope)).toBe(false)
    expect(consumeSpy).not.toHaveBeenCalled()
    delete process.env.RATE_LIMIT_STRATEGY

    expect(await consumeCustomEmailTextBudget({
      resolve: () => { throw new Error('missing rateLimiterService') },
    }, scope)).toBe(false)

    expect(await consumeCustomEmailTextBudget(
      containerFor({ consume: jest.fn().mockRejectedValue(new Error('offline')) }),
      scope,
    )).toBe(false)

    const reportedCodes = reportErrorSpy.mock.calls.map(([, ctx]) => ctx?.code)
    expect(reportedCodes).toEqual([
      'checkout.custom_email_text_budget_config_failed',
      'checkout.custom_email_text_budget_resolve_failed',
      'checkout.custom_email_text_budget_consume_failed',
    ])
    for (const code of reportedCodes) {
      expect(code).toMatch(ERROR_CODE_SHAPE)
    }
  })

  it('fails closed on custom text when rateLimiterService is missing, degraded, or throws, even if telemetry throws', async () => {
    jest.spyOn(telemetryRuntime, 'getTelemetryRuntime').mockReturnValue({
      reportError: () => { throw new Error('telemetry sink exploded') },
    } as never)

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
