/** @jest-environment node */
import { runWithRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { RateLimiterService } from '../service'
import {
  enforceIpRateLimit,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
  resolveRateLimiterService,
  setRateLimiterResolver,
  shouldBypassRateLimitInTestMode,
  TEST_RATE_LIMIT_HEADER,
} from '../helpers'
import type { RateLimitConfig, RateLimitGlobalConfig } from '../types'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

const RL_GLOBAL_KEY = '__openMercatoRateLimiterService__'

const limitConfig: RateLimitConfig = {
  points: 2,
  duration: 60,
  keyPrefix: 'enforce-ip-test',
}

function createService(overrides: Partial<RateLimitGlobalConfig> = {}): RateLimiterService {
  return new RateLimiterService({
    enabled: true,
    strategy: 'memory',
    keyPrefix: 'test',
    trustProxyDepth: 1,
    ...overrides,
  })
}

function makeRequest(headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/api/test', { headers })
}

describe('enforceIpRateLimit', () => {
  const originalEnv = process.env
  let service: RateLimiterService | null = null

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv, RATE_LIMIT_ENABLED: 'true' }
    delete process.env.OM_INTEGRATION_TEST
    delete process.env.OM_TEST_MODE
    delete process.env.OM_TEST_RATE_LIMIT_MODE
    delete process.env.OM_TEST_IP_RATE_LIMIT_MODE
    delete process.env.OM_TEST_AUTH_RATE_LIMIT_MODE
    delete (globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]
    setRateLimiterResolver(null)
    jest.mocked(resolveTranslations).mockResolvedValue({
      translate: (key: string, fallback?: string) => {
        if (key === RATE_LIMIT_ERROR_KEY) return 'Translated rate limit'
        if (key === RATE_LIMIT_UNAVAILABLE_KEY) return 'Translated unavailable'
        return fallback ?? key
      },
    } as Awaited<ReturnType<typeof resolveTranslations>>)
  })

  afterEach(async () => {
    process.env = originalEnv
    delete (globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]
    setRateLimiterResolver(null)
    if (service) {
      await service.destroy()
      service = null
    }
  })

  it('returns null when the request is allowed', async () => {
    service = createService()
    const res = await enforceIpRateLimit(
      makeRequest({ 'x-forwarded-for': '203.0.113.10' }),
      limitConfig,
      { rateLimiterService: service },
    )
    expect(res).toBeNull()
  })

  it('returns 429 with Retry-After, X-RateLimit-*, and translated message when limit is exceeded', async () => {
    service = createService()
    const req = makeRequest({ 'x-forwarded-for': '203.0.113.11' })
    expect(await enforceIpRateLimit(req, limitConfig, { rateLimiterService: service })).toBeNull()
    expect(await enforceIpRateLimit(req, limitConfig, { rateLimiterService: service })).toBeNull()

    const res = await enforceIpRateLimit(req, limitConfig, { rateLimiterService: service })
    expect(res).not.toBeNull()
    expect(res!.status).toBe(429)
    expect(await res!.json()).toEqual({ error: 'Translated rate limit' })
    expect(Number(res!.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(res!.headers.get('X-RateLimit-Limit')).toBe('2')
    expect(res!.headers.get('X-RateLimit-Remaining')).toBe('0')
  })

  it('falls back to English error message when translations throw', async () => {
    jest.mocked(resolveTranslations).mockRejectedValue(new Error('no scope'))
    service = createService()
    const req = makeRequest({ 'x-forwarded-for': '203.0.113.12' })
    await enforceIpRateLimit(req, { ...limitConfig, points: 1 }, { rateLimiterService: service })
    const res = await enforceIpRateLimit(req, { ...limitConfig, points: 1 }, { rateLimiterService: service })
    expect(res?.status).toBe(429)
    expect(await res?.json()).toEqual({ error: RATE_LIMIT_ERROR_FALLBACK })
  })

  it('is a no-op when no trusted client IP can be determined', async () => {
    service = createService({ trustProxyDepth: 0 })
    const consumeSpy = jest.spyOn(service, 'consume')

    const res = await enforceIpRateLimit(
      makeRequest({ 'x-forwarded-for': '203.0.113.10' }),
      limitConfig,
      { rateLimiterService: service },
    )
    expect(res).toBeNull()
    expect(consumeSpy).not.toHaveBeenCalled()
  })

  it('uses fallbackKey when no client IP can be determined', async () => {
    service = createService({ trustProxyDepth: 0 })
    const consumeSpy = jest.spyOn(service, 'consume')

    const res = await enforceIpRateLimit(
      makeRequest(),
      limitConfig,
      { rateLimiterService: service, fallbackKey: 'global' },
    )
    expect(res).toBeNull()
    expect(consumeSpy).toHaveBeenCalledWith('global', limitConfig)
  })

  it('supports a custom key builder receiving the extracted client IP or null', async () => {
    service = createService({ trustProxyDepth: 1 })
    const consumeSpy = jest.spyOn(service, 'consume')

    await enforceIpRateLimit(
      makeRequest({ 'x-forwarded-for': '198.51.100.5' }),
      limitConfig,
      { rateLimiterService: service, key: (ip) => `ep:${ip ? `ip:${ip}` : 'global'}` },
    )
    await enforceIpRateLimit(
      makeRequest(),
      limitConfig,
      { rateLimiterService: service, key: (ip) => `ep:${ip ? `ip:${ip}` : 'global'}` },
    )

    expect(consumeSpy).toHaveBeenNthCalledWith(1, 'ep:ip:198.51.100.5', limitConfig)
    expect(consumeSpy).toHaveBeenNthCalledWith(2, 'ep:global', limitConfig)
  })

  it('skips when the key builder returns null', async () => {
    service = createService({ trustProxyDepth: 1 })
    const consumeSpy = jest.spyOn(service, 'consume')

    const res = await enforceIpRateLimit(
      makeRequest({ 'x-forwarded-for': '198.51.100.5' }),
      limitConfig,
      { rateLimiterService: service, key: () => null },
    )
    expect(res).toBeNull()
    expect(consumeSpy).not.toHaveBeenCalled()
  })

  describe('fail-open default', () => {
    it('returns null when no rate limiter service is available', async () => {
      const res = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.10' }),
        limitConfig,
      )
      expect(res).toBeNull()
    })

    it('returns null when consume() returns degraded', async () => {
      service = createService()
      jest.spyOn(service, 'consume').mockResolvedValue({
        allowed: true,
        remainingPoints: 2,
        msBeforeNext: 0,
        consumedPoints: 0,
        degraded: true,
      })

      const res = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.10' }),
        limitConfig,
        { rateLimiterService: service },
      )
      expect(res).toBeNull()
    })

    it('returns null when consume() throws and reports telemetry when configured', async () => {
      service = createService()
      const boom = new Error('redis down')
      jest.spyOn(service, 'consume').mockRejectedValue(boom)

      const res = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.10' }),
        limitConfig,
        {
          rateLimiterService: service,
          telemetryModule: 'directory',
          telemetryCode: 'directory.rate_limit_failed',
        },
      )
      expect(res).toBeNull()
      expect(reportTelemetryError).toHaveBeenCalledWith(boom, {
        module: 'directory',
        code: 'directory.rate_limit_failed',
      })
    })
  })

  describe('fail-closed opt-in', () => {
    it('returns 503 with localized message when limiter is missing and rate limiting is enabled', async () => {
      const res = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.10' }),
        limitConfig,
        { failClosed: true },
      )
      expect(res?.status).toBe(503)
      expect(await res?.json()).toEqual({ error: 'Translated unavailable' })
    })

    it('returns null when limiter is missing and RATE_LIMIT_ENABLED=false', async () => {
      process.env.RATE_LIMIT_ENABLED = 'false'
      const res = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.10' }),
        limitConfig,
        { failClosed: true },
      )
      expect(res).toBeNull()
    })

    it('returns 503 when consume() returns degraded', async () => {
      service = createService()
      jest.spyOn(service, 'consume').mockResolvedValue({
        allowed: true,
        remainingPoints: 2,
        msBeforeNext: 0,
        consumedPoints: 0,
        degraded: true,
      })

      const res = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.10' }),
        limitConfig,
        { rateLimiterService: service, failClosed: true },
      )
      expect(res?.status).toBe(503)
      expect(await res?.json()).toEqual({ error: 'Translated unavailable' })
      expect(resolveTranslations).toHaveBeenCalledTimes(1)
    })

    it('returns 503 when consume() throws and sanitizes reported telemetry error', async () => {
      service = createService()
      jest.spyOn(service, 'consume').mockRejectedValue(new Error('secret redis host'))
      jest.mocked(resolveTranslations).mockRejectedValue(new Error('no scope'))

      const res = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.10' }),
        limitConfig,
        {
          rateLimiterService: service,
          failClosed: true,
          telemetryModule: 'sales',
          telemetryCode: 'sales.rate_limit_unavailable',
        },
      )
      expect(res?.status).toBe(503)
      expect(await res?.json()).toEqual({ error: RATE_LIMIT_UNAVAILABLE_FALLBACK })
      expect(reportTelemetryError).toHaveBeenCalledWith(
        new Error('[internal] Rate limiter unavailable'),
        { module: 'sales', code: 'sales.rate_limit_unavailable' },
      )
    })
  })

  describe('DI resolution without importing core bootstrap', () => {
    it('resolves strictly from the supplied container without leaking globalThis', () => {
      service = createService()
      ;(globalThis as Record<string, unknown>)[RL_GLOBAL_KEY] = service

      const emptyContainer = {
        hasRegistration: () => false,
        resolve: jest.fn(),
      }
      expect(resolveRateLimiterService({ container: emptyContainer })).toBeNull()

      const filledContainer = {
        hasRegistration: (name: string) => name === 'rateLimiterService',
        resolve: (name: string) => (name === 'rateLimiterService' ? service : undefined),
      }
      expect(resolveRateLimiterService({ container: filledContainer })).toBe(service)
    })

    it('resolves from the active request scope container', () => {
      service = createService()
      const scoped = {
        resolve: <T = unknown>(name: string) => (name === 'rateLimiterService' ? service : null) as T,
      }
      expect(runWithRequestScopeContainer(scoped, () => resolveRateLimiterService())).toBe(service)
    })

    it('falls back to globalThis and registered lazy resolver', () => {
      service = createService()
      ;(globalThis as Record<string, unknown>)[RL_GLOBAL_KEY] = service
      expect(resolveRateLimiterService()).toBe(service)

      delete (globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]
      const resolver = jest.fn(() => service)
      setRateLimiterResolver(resolver)
      expect(resolveRateLimiterService()).toBe(service)
      expect(resolver).toHaveBeenCalledTimes(1)
    })
  })

  describe('unified test-mode escape hatch', () => {
    it('never bypasses in production', () => {
      expect(shouldBypassRateLimitInTestMode(makeRequest(), {
        NODE_ENV: 'production',
        OM_INTEGRATION_TEST: 'true',
        OM_TEST_MODE: '1',
        OM_TEST_IP_RATE_LIMIT_MODE: 'opt-in',
      })).toBe(false)
    })

    it('bypasses in opt-in integration mode without x-om-test-rate-limit: on and enforces failClosed with it', async () => {
      process.env.NODE_ENV = 'test'
      process.env.OM_INTEGRATION_TEST = 'true'
      process.env.OM_TEST_MODE = '1'
      process.env.OM_TEST_RATE_LIMIT_MODE = 'enabled'
      process.env.OM_TEST_IP_RATE_LIMIT_MODE = 'opt-in'
      service = createService()
      const consumeSpy = jest.spyOn(service, 'consume')

      const bypassed = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.10' }),
        limitConfig,
        { rateLimiterService: service, failClosed: true },
      )
      expect(bypassed).toBeNull()
      expect(consumeSpy).not.toHaveBeenCalled()

      const enforced = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.10', [TEST_RATE_LIMIT_HEADER]: 'on' }),
        limitConfig,
        { rateLimiterService: service, failClosed: true },
      )
      expect(enforced).toBeNull()
      expect(consumeSpy).toHaveBeenCalledTimes(1)
    })

    it('keeps non-auth routes enforced when only OM_TEST_AUTH_RATE_LIMIT_MODE is opt-in', () => {
      expect(shouldBypassRateLimitInTestMode(makeRequest(), {
        NODE_ENV: 'test',
        OM_INTEGRATION_TEST: 'true',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
        OM_TEST_AUTH_RATE_LIMIT_MODE: 'opt-in',
      })).toBe(false)

      expect(shouldBypassRateLimitInTestMode(
        makeRequest(),
        {
          NODE_ENV: 'test',
          OM_INTEGRATION_TEST: 'true',
          OM_TEST_MODE: '1',
          OM_TEST_RATE_LIMIT_MODE: 'enabled',
          OM_TEST_AUTH_RATE_LIMIT_MODE: 'opt-in',
        },
        'OM_TEST_AUTH_RATE_LIMIT_MODE',
      )).toBe(true)
    })

    it('supports keyPrefix, custom messages, container without hasRegistration, and reports failClosed missing/degraded/throwing telemetry with localized 503', async () => {
      service = createService()
      const consumeSpy = jest.spyOn(service, 'consume')
      await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.42' }),
        limitConfig,
        {
          container: { resolve: (name: string) => (name === 'rateLimiterService' ? service : null) },
          keyPrefix: 'custom',
          errorMessage: 'Custom 429',
        },
      )
      expect(consumeSpy).toHaveBeenCalledWith('custom:203.0.113.42', limitConfig)

      const missing = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.42' }),
        limitConfig,
        { failClosed: true, telemetryModule: 'sales', telemetryCode: 'sales.rl_unavailable' },
      )
      expect(missing?.status).toBe(503)
      expect(await missing?.json()).toEqual({ error: 'Translated unavailable' })
      expect(reportTelemetryError).toHaveBeenCalledTimes(1)

      jest.spyOn(service, 'consume').mockResolvedValueOnce({
        allowed: true, remainingPoints: 2, msBeforeNext: 0, consumedPoints: 0, degraded: true,
      })
      const degraded = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.42' }),
        limitConfig,
        { rateLimiterService: service, failClosed: true, unavailableMessage: 'Custom 503', telemetryModule: 'sales', telemetryCode: 'sales.rl_unavailable' },
      )
      expect(degraded?.status).toBe(503)
      expect(await degraded?.json()).toEqual({ error: 'Custom 503' })
      expect(reportTelemetryError).toHaveBeenCalledTimes(2)

      const keyThrow = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.42' }),
        limitConfig,
        {
          rateLimiterService: service,
          failClosed: true,
          key: () => { throw new Error('key boom') },
          telemetryModule: 'sales',
          telemetryCode: 'sales.rl_unavailable',
        },
      )
      expect(keyThrow?.status).toBe(503)
      expect(await keyThrow?.json()).toEqual({ error: 'Translated unavailable' })
      expect(reportTelemetryError).toHaveBeenCalledTimes(3)

      setRateLimiterResolver(() => { throw new Error('resolver boom') })
      const resolverThrow = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.42' }),
        limitConfig,
        { failClosed: true, telemetryModule: 'sales', telemetryCode: 'sales.rl_unavailable' },
      )
      expect(resolverThrow?.status).toBe(503)
      expect(await resolverThrow?.json()).toEqual({ error: 'Translated unavailable' })
      expect(reportTelemetryError).toHaveBeenCalledTimes(4)
    })

    it('invokes telemetryAttributes, onMissingRateLimiter, onError, and onTelemetryError safely without disrupting decisions', async () => {
      const onMissingRateLimiter = jest.fn(() => { throw new Error('hook boom') })
      const missingRes = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.43' }),
        limitConfig,
        { rateLimiterService: null, onMissingRateLimiter },
      )
      expect(missingRes).toBeNull()
      expect(onMissingRateLimiter).toHaveBeenCalledTimes(1)

      const limiterError = new Error('redis down')
      const telemetryError = new Error('telemetry sink down')
      const onError = jest.fn(() => { throw new Error('onError boom') })
      const onTelemetryError = jest.fn(() => { throw new Error('onTelemetryError boom') })
      jest.mocked(reportTelemetryError).mockImplementationOnce(() => { throw telemetryError })

      const throwingService = {
        trustProxyDepth: 1,
        consume: jest.fn(async () => { throw limiterError }),
      } as unknown as RateLimiterService

      const failOpenRes = await enforceIpRateLimit(
        makeRequest({ 'x-forwarded-for': '203.0.113.44' }),
        limitConfig,
        {
          rateLimiterService: throwingService,
          telemetryModule: 'webhooks',
          telemetryCode: 'webhooks.inbound_rate_limit_failed',
          telemetryAttributes: { endpointId: 'ep_1' },
          onError,
          onTelemetryError,
        },
      )
      expect(failOpenRes).toBeNull()
      expect(onError).toHaveBeenCalledWith(limiterError)
      expect(reportTelemetryError).toHaveBeenCalledWith(
        limiterError,
        {
          module: 'webhooks',
          code: 'webhooks.inbound_rate_limit_failed',
          attributes: { endpointId: 'ep_1' },
        },
      )
      expect(onTelemetryError).toHaveBeenCalledWith(telemetryError, limiterError)
    })
  })
})
