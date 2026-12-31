/** @jest-environment node */
const mockLogger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback: string) => `t:${key}:${fallback}` })),
}))
jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({ child: () => mockLogger }),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  ASSISTED_SELLING_BUYER_RATE_LIMITS,
  ASSISTED_SELLING_CLIENT_IP_UNAVAILABLE_MESSAGE,
  buildAssistedSellingTokenRateLimitKey,
  enforceAssistedSellingBuyerRateLimit,
  readAssistedSellingBuyerRateLimitConfig,
  type AssistedSellingBuyerRateLimitEndpoint,
} from '../rateLimit'

type RateLimitModule = typeof import('../rateLimit')

const TOKEN = 'raw-guest-token-do-not-leak'
const ENDPOINTS: AssistedSellingBuyerRateLimitEndpoint[] = ['read', 'open', 'message', 'events']

type ConsumeResult = { allowed: boolean; degraded?: boolean; remainingPoints: number; msBeforeNext: number }

const allowed: ConsumeResult = { allowed: true, remainingPoints: 5, msBeforeNext: 0 }
const refused: ConsumeResult = { allowed: false, remainingPoints: 0, msBeforeNext: 30_000 }

function makeRequest(headers: Record<string, string> = {}) {
  return new Request('https://shop.example/api/assisted_selling/storefront/thread', { method: 'POST', headers })
}

function makeContainer(limiter: unknown | null, options: { resolveThrows?: boolean } = {}): AppContainer {
  return {
    hasRegistration: (name: string) => name === 'rateLimiterService' && limiter !== null,
    resolve: (name: string) => {
      if (options.resolveThrows) throw new Error('[internal] resolution failed')
      if (name === 'rateLimiterService' && limiter) return limiter
      throw new Error(`[internal] unknown ${name}`)
    },
  } as unknown as AppContainer
}

function makeLimiter(consume: jest.Mock, trustProxyDepth = 1) {
  return { trustProxyDepth, consume }
}

function consumeReturning(byKey: (key: string) => ConsumeResult) {
  return jest.fn(async (key: string, _config: unknown) => byKey(key))
}

const forwarded = { 'x-forwarded-for': '9.9.9.9' }

beforeEach(() => {
  mockLogger.error.mockClear()
  mockLogger.warn.mockClear()
  mockReportError.mockClear()
})

describe('buyer rate-limit configuration (§6.2)', () => {
  it('declares the four per-minute limits with their env prefixes', () => {
    expect(ASSISTED_SELLING_BUYER_RATE_LIMITS).toEqual({
      read: expect.objectContaining({ envPrefix: 'ASSISTED_SELLING_THREAD_READ', points: 120 }),
      open: expect.objectContaining({ envPrefix: 'ASSISTED_SELLING_THREAD_OPEN', points: 10 }),
      message: expect.objectContaining({ envPrefix: 'ASSISTED_SELLING_THREAD_MESSAGE', points: 30 }),
      events: expect.objectContaining({ envPrefix: 'ASSISTED_SELLING_THREAD_EVENTS', points: 240 }),
    })
    expect(readAssistedSellingBuyerRateLimitConfig('events')).toMatchObject({ points: 240, duration: 60, keyPrefix: 'assisted_selling_thread_events' })
  })

  it('reads RATE_LIMIT_ASSISTED_SELLING_THREAD_<ENDPOINT>_POINTS', () => {
    process.env.RATE_LIMIT_ASSISTED_SELLING_THREAD_OPEN_POINTS = '3'
    try {
      expect(readAssistedSellingBuyerRateLimitConfig('open').points).toBe(3)
    } finally {
      delete process.env.RATE_LIMIT_ASSISTED_SELLING_THREAD_OPEN_POINTS
    }
  })

  it('keys the token bucket on a digest that never holds the raw token', () => {
    const key = buildAssistedSellingTokenRateLimitKey(TOKEN)
    expect(key).toMatch(/^token:[0-9a-f]{64}$/)
    expect(key).not.toContain(TOKEN)
    expect(buildAssistedSellingTokenRateLimitKey(TOKEN)).toBe(key)
    expect(buildAssistedSellingTokenRateLimitKey(`${TOKEN}x`)).not.toBe(key)
  })
})

describe('enforceAssistedSellingBuyerRateLimit', () => {
  it('consumes the per-IP and the per-token bucket and lets the request through', async () => {
    const consume = consumeReturning(() => allowed)

    const response = await enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(consume)), makeRequest(forwarded), 'message', TOKEN)

    expect(response).toBeNull()
    expect(consume.mock.calls.map((call) => call[0])).toEqual(['ip:9.9.9.9', buildAssistedSellingTokenRateLimitKey(TOKEN)])
    expect(consume.mock.calls[0][1]).toMatchObject({ points: 30, keyPrefix: 'assisted_selling_thread_message' })
    expect(JSON.stringify(consume.mock.calls)).not.toContain(TOKEN)
  })

  it.each([
    ['the per-IP bucket', (key: string) => (key.startsWith('ip:') ? refused : allowed)],
    ['the per-token bucket', (key: string) => (key.startsWith('token:') ? refused : allowed)],
  ])('answers 429 with Retry-After when only %s is exhausted', async (_label, byKey) => {
    const consume = consumeReturning(byKey)

    const response = await enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(consume)), makeRequest(forwarded), 'read', TOKEN)

    expect(response?.status).toBe(429)
    expect(response?.headers.get('Retry-After')).toBe('30')
    expect(response?.headers.get('Cache-Control')).toBe('no-store')
    await expect(response?.json()).resolves.toEqual({ error: expect.stringContaining('api.errors.rateLimit') })
  })

  it('applies only the per-IP bucket without a token, and no bucket without a token or an IP', async () => {
    const consume = consumeReturning(() => allowed)
    await enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(consume)), makeRequest(forwarded), 'read', null)
    expect(consume.mock.calls.map((call) => call[0])).toEqual(['ip:9.9.9.9'])

    const noIp = consumeReturning(() => allowed)
    const response = await enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(noIp, 0)), makeRequest(forwarded), 'read', null)
    expect(response).toBeNull()
    expect(noIp).not.toHaveBeenCalled()
  })

  it('keeps the per-token bucket when the client IP cannot be read', async () => {
    const consume = consumeReturning(() => refused)

    const response = await enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(consume, 0)), makeRequest(forwarded), 'open', TOKEN)

    expect(response?.status).toBe(429)
    expect(consume.mock.calls.map((call) => call[0])).toEqual([buildAssistedSellingTokenRateLimitKey(TOKEN)])
  })

  it.each(ENDPOINTS)('fails closed with 503 rate_limiter_unavailable on %s when no limiter is registered', async (endpoint) => {
    const response = await enforceAssistedSellingBuyerRateLimit(makeContainer(null), makeRequest(), endpoint, TOKEN)

    expect(response?.status).toBe(503)
    expect(response?.headers.get('Cache-Control')).toBe('no-store')
    await expect(response?.json()).resolves.toEqual({ error: expect.stringContaining('api.errors.rateLimitUnavailable'), code: 'rate_limiter_unavailable' })
  })

  it('fails closed when resolving the registered limiter throws', async () => {
    const consume = consumeReturning(() => allowed)
    const response = await enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(consume), { resolveThrows: true }), makeRequest(), 'read', TOKEN)
    expect(response?.status).toBe(503)
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), { module: 'assisted_selling', code: 'assisted_selling.rate_limiter_resolution_failed' })
    expect(consume).not.toHaveBeenCalled()
  })

  it('reports a translation failure while retaining the rate-limit fallback', async () => {
    const failure = new Error('[internal] translation service unavailable')
    jest.mocked(resolveTranslations).mockRejectedValueOnce(failure)
    const consume = consumeReturning(() => refused)

    const response = await enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(consume)), makeRequest(forwarded), 'read', TOKEN)

    expect(response?.status).toBe(429)
    expect(response?.headers.get('Retry-After')).toBe('30')
    await expect(response?.json()).resolves.toEqual({ error: 'Too many requests. Please try again later.' })
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'assisted_selling', code: 'assisted_selling.rate_limit_translation_failed' })
  })

  it.each(ENDPOINTS)('fails closed with 503 on %s when the limiter is degraded', async (endpoint) => {
    const consume = consumeReturning(() => ({ ...allowed, degraded: true }))

    const response = await enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(consume)), makeRequest(forwarded), endpoint, TOKEN)

    expect(response?.status).toBe(503)
    await expect(response?.json()).resolves.toMatchObject({ code: 'rate_limiter_unavailable' })
  })

  it.each(ENDPOINTS)('fails closed with 503 on %s when the check throws, and reports it', async (endpoint) => {
    const failure = new Error('[internal] redis down')
    const consume = jest.fn(async () => {
      throw failure
    })

    const response = await enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(consume)), makeRequest(forwarded), endpoint, TOKEN)

    expect(response?.status).toBe(503)
    expect(response?.headers.get('Cache-Control')).toBe('no-store')
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'assisted_selling', code: 'assisted_selling.rate_limit_failed' })
  })

  it('lets a registered but disabled limiter allow the request', async () => {
    const consume = consumeReturning(() => ({ allowed: true, remainingPoints: 120, msBeforeNext: 0 }))
    const response = await enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(consume)), makeRequest(forwarded), 'events', TOKEN)
    expect(response).toBeNull()
  })
})

describe('unusable client IP flag (#9398)', () => {
  const originalNodeEnv = process.env.NODE_ENV

  afterEach(() => {
    Object.assign(process.env, { NODE_ENV: originalNodeEnv })
  })

  function isolatedModule(): RateLimitModule {
    let loaded: RateLimitModule | null = null
    jest.isolateModules(() => {
      loaded = jest.requireActual<RateLimitModule>('../rateLimit')
    })
    return loaded as unknown as RateLimitModule
  }

  it('names the setting to fix in the message', () => {
    expect(ASSISTED_SELLING_CLIENT_IP_UNAVAILABLE_MESSAGE).toBe(
      'Assisted-selling buyer rate limits cannot read the client IP (check RATE_LIMIT_TRUST_PROXY_DEPTH against your proxy chain); only the per-cart-token buckets apply.',
    )
  })

  it('reports an error with telemetry once per process in production', async () => {
    Object.assign(process.env, { NODE_ENV: 'production' })
    const isolated = isolatedModule()
    const consume = consumeReturning(() => allowed)
    const container = makeContainer(makeLimiter(consume, 0))

    await isolated.enforceAssistedSellingBuyerRateLimit(container, makeRequest(), 'read', TOKEN)
    await isolated.enforceAssistedSellingBuyerRateLimit(container, makeRequest(), 'events', TOKEN)

    expect(mockLogger.error).toHaveBeenCalledTimes(1)
    expect(mockLogger.error).toHaveBeenCalledWith(ASSISTED_SELLING_CLIENT_IP_UNAVAILABLE_MESSAGE, { trustProxyDepth: 0 })
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError.mock.calls[0][1]).toEqual({ module: 'assisted_selling', code: 'assisted_selling.rate_limit_client_ip_unavailable' })
    expect(mockLogger.warn).not.toHaveBeenCalled()
  })

  it('warns once outside production, without telemetry', async () => {
    Object.assign(process.env, { NODE_ENV: 'development' })
    const isolated = isolatedModule()
    const consume = consumeReturning(() => allowed)
    const container = makeContainer(makeLimiter(consume, 0))

    await isolated.enforceAssistedSellingBuyerRateLimit(container, makeRequest(), 'read', TOKEN)
    await isolated.enforceAssistedSellingBuyerRateLimit(container, makeRequest(), 'message', TOKEN)

    expect(mockLogger.warn).toHaveBeenCalledTimes(1)
    expect(mockLogger.warn).toHaveBeenCalledWith(ASSISTED_SELLING_CLIENT_IP_UNAVAILABLE_MESSAGE, { trustProxyDepth: 0 })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('flags nothing when the client IP is readable', async () => {
    const isolated = isolatedModule()
    const consume = consumeReturning(() => allowed)
    await isolated.enforceAssistedSellingBuyerRateLimit(makeContainer(makeLimiter(consume)), makeRequest(forwarded), 'read', TOKEN)
    expect(mockLogger.warn).not.toHaveBeenCalled()
    expect(mockLogger.error).not.toHaveBeenCalled()
  })
})
