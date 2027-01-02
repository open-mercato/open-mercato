/** @jest-environment node */
import { NextResponse } from 'next/server'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'

const mockGetCachedRateLimiterService = jest.fn()
jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: (...args: unknown[]) => mockGetCachedRateLimiterService(...args),
}))

const mockResolveTranslations = jest.fn()
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: (...args: unknown[]) => mockResolveTranslations(...args),
}))

const mockCheckRateLimit = jest.fn()
const mockGetClientIp = jest.fn()
jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
  getClientIp: (...args: unknown[]) => mockGetClientIp(...args),
  resolveRateLimiterService: (opts?: { rateLimiterService?: unknown }) => opts?.rateLimiterService ?? null,
  shouldBypassRateLimitInTestMode: (req: Request, env: Record<string, string | undefined> = process.env, optInEnvVar = 'OM_TEST_IP_RATE_LIMIT_MODE') => {
    if (env.NODE_ENV === 'production') return false
    if (env.OM_INTEGRATION_TEST !== 'true' && env.OM_INTEGRATION_TEST !== '1') return false
    if (env.OM_TEST_MODE !== '1') return false
    if (env[optInEnvVar] !== 'opt-in') return false
    return req.headers.get('x-om-test-rate-limit') !== 'on'
  },
  rateLimitUnavailableResponse: (message = 'Service temporarily unavailable. Please try again later.') =>
    NextResponse.json({ error: message }, { status: 503 }),
  RATE_LIMIT_FALLBACK_KEY: 'global',
  RATE_LIMIT_ERROR_KEY: 'api.errors.rateLimit',
  RATE_LIMIT_ERROR_FALLBACK: 'Too many requests. Please try again later.',
  RATE_LIMIT_UNAVAILABLE_KEY: 'api.errors.rateLimitUnavailable',
  RATE_LIMIT_UNAVAILABLE_FALLBACK: 'Service temporarily unavailable. Please try again later.',
}))

const mockLoggerWarn = jest.fn()
const mockLogger: Record<string, jest.Mock> = {
  warn: (...args: unknown[]) => mockLoggerWarn(...args),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  child: jest.fn(),
}
mockLogger.child.mockReturnValue(mockLogger)
jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: jest.fn(() => mockLogger),
}))

const mockComputeEmailHash = jest.fn()
jest.mock('@open-mercato/core/modules/auth/lib/emailHash', () => ({
  computeEmailHash: (...args: unknown[]) => mockComputeEmailHash(...args),
}))

import {
  checkAuthRateLimit,
  resetAuthRateLimit,
  resetDirectModeBurstWarning,
  resetTrustProxyDepthWarning,
} from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import {
  AUTH_RATE_LIMIT_CLIENT_COOKIE,
  createAuthRateLimitClientToken,
} from '@open-mercato/core/modules/auth/lib/rateLimitClientCookie'

const ipConfig: RateLimitConfig = { points: 20, duration: 60, blockDuration: 60, keyPrefix: 'login-ip' }
const compoundConfig: RateLimitConfig = { points: 5, duration: 60, blockDuration: 60, keyPrefix: 'login' }

function makeRequest(): Request {
  return new Request('http://localhost/api/auth/login', { method: 'POST' })
}

function makeFakeService(overrides?: Partial<{ trustProxyDepth: number; delete: jest.Mock; get: jest.Mock }>) {
  return {
    trustProxyDepth: overrides?.trustProxyDepth ?? 1,
    delete: overrides?.delete ?? jest.fn(),
    get: overrides?.get ?? jest.fn().mockResolvedValue(null),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  resetTrustProxyDepthWarning()
  resetDirectModeBurstWarning()
  mockResolveTranslations.mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? '',
  })
  mockComputeEmailHash.mockImplementation((email: string) => `hash_${email}`)
})

describe('checkAuthRateLimit', () => {
  it('returns { error: null } when rate limiter service is null (fail-open)', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(null)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'user@example.com',
    })

    expect(result.error).toBeNull()
    expect(result.compoundKey).toBeNull()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('uses bounded fallback keys when no trusted client IP is available', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService())
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockResolvedValue(null)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'user@example.com',
    })

    expect(result.error).toBeNull()
    expect(result.compoundKey).toBe('global:hash_user@example.com')
    expect(mockCheckRateLimit).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      ipConfig,
      'global',
      expect.any(String),
    )
    expect(mockCheckRateLimit).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      compoundConfig,
      'global:hash_user@example.com',
      expect.any(String),
    )
  })

  it('checks the identifier before charging the shared fallback quota', async () => {
    const limited = NextResponse.json({ error: 'Too many requests' }, { status: 429 })
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 0 }))
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(async (_service, _config, key: string) =>
      key === 'global:hash_first@example.com' ? limited : null,
    )
    const options = { req: makeRequest(), ipConfig, compoundConfig, isolateByIdentifierWithoutTrustedIp: true }
    const first = await checkAuthRateLimit({ ...options, compoundIdentifier: 'first@example.com' })
    const second = await checkAuthRateLimit({ ...options, compoundIdentifier: 'second@example.com' })

    expect(first.error).toBe(limited)
    expect(second.error).toBeNull()
    expect(second.compoundKey).toBe('global:hash_second@example.com')
    expect(mockGetClientIp).toHaveBeenCalledWith(options.req, 0)
    expect(mockCheckRateLimit.mock.calls.map(([, config, key]) => [config, key])).toEqual([
      [compoundConfig, 'global:hash_first@example.com'],
      [compoundConfig, 'global:hash_second@example.com'],
      [ipConfig, 'global'],
    ])
  })

  it('enforces both quotas and leaves a new identifier unallocated when the fallback is full', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>('@open-mercato/shared/lib/ratelimit/service')
    const { checkRateLimit: checkWithRealLimiter } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>('@open-mercato/shared/lib/ratelimit/helpers')
    const service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'fallback-regression', trustProxyDepth: 0 })
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(checkWithRealLimiter)
    const options = {
      req: makeRequest(),
      ipConfig: { ...ipConfig, points: 2 },
      compoundConfig: { ...compoundConfig, points: 1 },
      isolateByIdentifierWithoutTrustedIp: true,
    }
    try {
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: 'first@example.test' })).error).toBeNull()
      const identifierLimit = await checkAuthRateLimit({ ...options, compoundIdentifier: 'first@example.test' })
      expect(identifierLimit.error?.status).toBe(429)
      expect(identifierLimit.error?.headers.get('X-RateLimit-Limit')).toBe('1')
      expect(await service.get('global', options.ipConfig)).toMatchObject({ consumedPoints: 1 })
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: 'second@example.test' })).error).toBeNull()

      const fallbackLimit = await checkAuthRateLimit({ ...options, compoundIdentifier: 'third@example.test' })
      expect(fallbackLimit.error?.status).toBe(429)
      expect(fallbackLimit.error?.headers.get('X-RateLimit-Limit')).toBe('2')
      expect(fallbackLimit.error?.headers.get('Retry-After')).toMatch(/^[1-9]\d*$/)
      expect(await service.get('global:hash_third@example.test', options.compoundConfig)).toBeNull()
    } finally {
      await service.destroy()
    }
  })

  it('prevents global lockout across invented identifiers in slowdown mode while still blocking same-identifier brute force (#14949)', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>('@open-mercato/shared/lib/ratelimit/service')
    const { checkRateLimit: checkWithRealLimiter } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>('@open-mercato/shared/lib/ratelimit/helpers')
    const service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'slowdown-regression', trustProxyDepth: 0 })
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(checkWithRealLimiter)

    const options = {
      req: makeRequest(),
      ipConfig: { ...ipConfig, points: 3 },
      compoundConfig: { ...compoundConfig, points: 2 },
      isolateByIdentifierWithoutTrustedIp: true,
      directModeFallbackMode: 'slowdown' as const,
      directModeSlowdownDelayMs: 0,
    }
    try {
      // Exhaust the shared global threshold (3) using distinct invented identifiers
      for (let i = 1; i <= 5; i += 1) {
        const res = await checkAuthRateLimit({ ...options, compoundIdentifier: `invented-${i}@example.test` })
        expect(res.error).toBeNull()
      }

      // Warning logged once (throttled) when cross-identifier traffic exceeded the shared threshold
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('RATE_LIMIT_TRUST_PROXY_DEPTH'),
        expect.objectContaining({
          code: 'auth.rate_limit_direct_mode_burst',
          keyPrefix: 'login-ip',
          limit: 3,
        }),
      )

      // An unrelated legitimate identifier MUST still be allowed (not 429!)
      const legitimate = await checkAuthRateLimit({ ...options, compoundIdentifier: 'legit@example.test' })
      expect(legitimate.error).toBeNull()
      expect(legitimate.compoundKey).toBe('global:hash_legit@example.test')

      // Repeated attempts against the SAME identifier are still strictly blocked pre-auth at compoundConfig.points (2)
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: 'legit@example.test' })).error).toBeNull()
      const blockedSame = await checkAuthRateLimit({ ...options, compoundIdentifier: 'legit@example.test' })
      expect(blockedSame.error?.status).toBe(429)
      expect(blockedSame.error?.headers.get('X-RateLimit-Limit')).toBe('2')
      expect(blockedSame.error?.headers.get('Retry-After')).toMatch(/^[1-9]\d*$/)
    } finally {
      await service.destroy()
    }
  })

  it('enforces per-identifier ipConfig ceiling in slowdown mode when ipConfig.points < compoundConfig.points', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>('@open-mercato/shared/lib/ratelimit/service')
    const { checkRateLimit: checkWithRealLimiter } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>('@open-mercato/shared/lib/ratelimit/helpers')
    const service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'slowdown-ip-lower', trustProxyDepth: 0 })
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(checkWithRealLimiter)

    const options = {
      req: makeRequest(),
      ipConfig: { ...ipConfig, points: 2 },
      compoundConfig: { ...compoundConfig, points: 5 },
      isolateByIdentifierWithoutTrustedIp: true,
      directModeFallbackMode: 'slowdown' as const,
      directModeSlowdownDelayMs: 0,
    }
    try {
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: 'alpha@example.test' })).error).toBeNull()
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: 'alpha@example.test' })).error).toBeNull()
      const blockedAlpha = await checkAuthRateLimit({ ...options, compoundIdentifier: 'alpha@example.test' })
      expect(blockedAlpha.error?.status).toBe(429)
      expect(blockedAlpha.error?.headers.get('X-RateLimit-Limit')).toBe('2')

      // Another identifier is unaffected even though shared global has consumed 2 points
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: 'beta@example.test' })).error).toBeNull()
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: 'gamma@example.test' })).error).toBeNull()

      // Checking tighter ipConfig before compoundConfig means the rejected 3rd attempt on alpha did not over-charge compoundConfig
      expect(await service.get('global:hash_alpha@example.test', options.compoundConfig)).toMatchObject({ consumedPoints: 2 })
    } finally {
      await service.destroy()
    }
  })

  it('keeps blank-identifier floods blocked on global without locking out valid identifiers in slowdown mode', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>('@open-mercato/shared/lib/ratelimit/service')
    const { checkRateLimit: checkWithRealLimiter } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>('@open-mercato/shared/lib/ratelimit/helpers')
    const service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'slowdown-blank', trustProxyDepth: 0 })
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(checkWithRealLimiter)

    const options = {
      req: makeRequest(),
      ipConfig: { ...ipConfig, points: 2 },
      compoundConfig: { ...compoundConfig, points: 5 },
      isolateByIdentifierWithoutTrustedIp: true,
      directModeFallbackMode: 'slowdown' as const,
      directModeSlowdownDelayMs: 0,
    }
    try {
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: '' })).error).toBeNull()
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: '' })).error).toBeNull()
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: '' })).error?.status).toBe(429)

      // Valid identifier still succeeds instead of being globally locked out
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: 'valid@example.test' })).error).toBeNull()
    } finally {
      await service.destroy()
    }
  })

  it('applies bounded progressive delay and honors req.signal abort when slowdown threshold is exceeded', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>('@open-mercato/shared/lib/ratelimit/service')
    const { checkRateLimit: checkWithRealLimiter } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>('@open-mercato/shared/lib/ratelimit/helpers')
    const service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'slowdown-delay', trustProxyDepth: 0 })
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(checkWithRealLimiter)

    try {
      const baseOptions = {
        ipConfig: { ...ipConfig, points: 1 },
        compoundConfig: { ...compoundConfig, points: 5 },
        isolateByIdentifierWithoutTrustedIp: true,
        directModeFallbackMode: 'slowdown' as const,
        directModeSlowdownDelayMs: 50,
      }
      expect((await checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'one@example.test' })).error).toBeNull()

      const start = Date.now()
      const delayed = await checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'two@example.test' })
      expect(delayed.error).toBeNull()
      expect(Date.now() - start).toBeGreaterThanOrEqual(30)

      // Pre-aborted signal short-circuits with 408 before allocating buckets or running downstream auth work
      const preAbortedController = new AbortController()
      preAbortedController.abort()
      const preAbortStart = Date.now()
      const preAborted = await checkAuthRateLimit({
        ...baseOptions,
        directModeSlowdownDelayMs: 500,
        req: new Request('http://localhost/api/auth/login', { method: 'POST', signal: preAbortedController.signal }),
        compoundIdentifier: 'three@example.test',
      })
      expect(preAborted.error?.status).toBe(408)
      expect(preAborted.compoundKey).toBeNull()
      expect(Date.now() - preAbortStart).toBeLessThan(200)
      expect(await service.get('global:hash_three@example.test', baseOptions.compoundConfig)).toBeNull()

      // Aborting mid-wait cancels the timer immediately and rejects with 408 so clients cannot bypass slowdown
      const midAbortController = new AbortController()
      setTimeout(() => midAbortController.abort(), 30)
      const midAbortStart = Date.now()
      const midAborted = await checkAuthRateLimit({
        ...baseOptions,
        directModeSlowdownDelayMs: 500,
        req: new Request('http://localhost/api/auth/login', { method: 'POST', signal: midAbortController.signal }),
        compoundIdentifier: 'four@example.test',
      })
      expect(midAborted.error?.status).toBe(408)
      expect(midAborted.compoundKey).toBeNull()
      expect(Date.now() - midAbortStart).toBeLessThan(250)
      // Mid-wait abort must happen BEFORE allocating per-identifier buckets
      expect(await service.get('global:hash_four@example.test', baseOptions.compoundConfig)).toBeNull()
    } finally {
      await service.destroy()
    }
  })

  it('enforces hard aggregate ceiling in slowdown mode BEFORE allocating per-identifier buckets', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>('@open-mercato/shared/lib/ratelimit/service')
    const { checkRateLimit: checkWithRealLimiter } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>('@open-mercato/shared/lib/ratelimit/helpers')
    const service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'slowdown-agg-cap', trustProxyDepth: 0 })
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(checkWithRealLimiter)

    try {
      const options = {
        req: makeRequest(),
        ipConfig: { ...ipConfig, points: 2 },
        compoundConfig: { ...compoundConfig, points: 5 },
        isolateByIdentifierWithoutTrustedIp: true,
        directModeFallbackMode: 'slowdown' as const,
        directModeSlowdownDelayMs: 0,
        directModeAggregateMaxPoints: 4,
      }

      for (let i = 1; i <= 4; i += 1) {
        const res = await checkAuthRateLimit({ ...options, compoundIdentifier: `user-${i}@example.test` })
        expect(res.error).toBeNull()
      }

      // 5th distinct identifier exceeds aggregate ceiling (4) -> 429 BEFORE allocating identifier bucket
      const blocked = await checkAuthRateLimit({ ...options, compoundIdentifier: 'overflow@example.test' })
      expect(blocked.error?.status).toBe(429)
      expect(blocked.error?.headers.get('X-RateLimit-Limit')).toBe('4')
      expect(blocked.compoundKey).toBeNull()
      expect(await service.get('global:hash_overflow@example.test', options.compoundConfig)).toBeNull()
      expect(await service.get('identifier:global:hash_overflow@example.test', options.ipConfig)).toBeNull()
    } finally {
      await service.destroy()
    }
  })

  it('serializes concurrent overflow requests and fails fast with 429 past directModeMaxPending without allocating buckets', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>('@open-mercato/shared/lib/ratelimit/service')
    const { checkRateLimit: checkWithRealLimiter } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>('@open-mercato/shared/lib/ratelimit/helpers')
    const service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'slowdown-queue-cap', trustProxyDepth: 0 })
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(checkWithRealLimiter)

    try {
      const baseOptions = {
        ipConfig: { ...ipConfig, points: 1 },
        compoundConfig: { ...compoundConfig, points: 5 },
        isolateByIdentifierWithoutTrustedIp: true,
        directModeFallbackMode: 'slowdown' as const,
        directModeSlowdownDelayMs: 60,
        directModeMaxPending: 2,
      }
      // Consume the normal quota (1) so subsequent requests enter overflow admission
      expect((await checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'seed@example.test' })).error).toBeNull()

      const start = Date.now()
      const [first, second, third, fourth] = await Promise.all([
        checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'c1@example.test' }),
        checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'c2@example.test' }),
        checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'c3@example.test' }),
        checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'c4@example.test' }),
      ])
      const elapsed = Date.now() - start

      // First two admitted serially (total >= ~100ms, proving serialization rather than parallel timers)
      expect(first.error).toBeNull()
      expect(second.error).toBeNull()
      expect(elapsed).toBeGreaterThanOrEqual(90)

      // Third and fourth rejected immediately with 429 and ZERO per-identifier buckets allocated
      expect(third.error?.status).toBe(429)
      expect(third.compoundKey).toBeNull()
      expect(fourth.error?.status).toBe(429)
      expect(fourth.compoundKey).toBeNull()
      expect(await service.get('global:hash_c3@example.test', baseOptions.compoundConfig)).toBeNull()
      expect(await service.get('global:hash_c4@example.test', baseOptions.compoundConfig)).toBeNull()
    } finally {
      await service.destroy()
    }
  })

  it('removes an aborted queued overflow request immediately and frees its pending slot', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>('@open-mercato/shared/lib/ratelimit/service')
    const { checkRateLimit: checkWithRealLimiter } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>('@open-mercato/shared/lib/ratelimit/helpers')
    const service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'slowdown-queue-abort', trustProxyDepth: 0 })
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(checkWithRealLimiter)

    try {
      const baseOptions = {
        ipConfig: { ...ipConfig, points: 1 },
        compoundConfig: { ...compoundConfig, points: 5 },
        isolateByIdentifierWithoutTrustedIp: true,
        directModeFallbackMode: 'slowdown' as const,
        directModeSlowdownDelayMs: 80,
        directModeMaxPending: 2,
      }
      expect((await checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'seed@example.test' })).error).toBeNull()

      const queuedController = new AbortController()
      const firstPromise = checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'active@example.test' })
      const secondPromise = checkAuthRateLimit({
        ...baseOptions,
        req: new Request('http://localhost/api/auth/login', { method: 'POST', signal: queuedController.signal }),
        compoundIdentifier: 'queued-abort@example.test',
      })
      // Let both enter the overflow gate, then abort the queued one
      await new Promise((resolve) => setTimeout(resolve, 15))
      queuedController.abort()
      const secondRes = await secondPromise
      expect(secondRes.error?.status).toBe(408)
      expect(await service.get('global:hash_queued-abort@example.test', baseOptions.compoundConfig)).toBeNull()

      // Freed slot immediately accepts a replacement request
      const replacementRes = await checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'replacement@example.test' })
      const firstRes = await firstPromise
      expect(firstRes.error).toBeNull()
      expect(replacementRes.error).toBeNull()
    } finally {
      await service.destroy()
    }
  })

  it('caps distinct direct-mode identifiers per prefix before allocating new rate-limiter store entries', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>('@open-mercato/shared/lib/ratelimit/service')
    const { checkRateLimit: checkWithRealLimiter } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>('@open-mercato/shared/lib/ratelimit/helpers')
    const service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'slowdown-card-cap', trustProxyDepth: 0 })
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(checkWithRealLimiter)

    try {
      const options = {
        req: makeRequest(),
        ipConfig: { ...ipConfig, points: 2 },
        compoundConfig: { ...compoundConfig, points: 5 },
        isolateByIdentifierWithoutTrustedIp: true,
        useSignedClientCookieWithoutTrustedIp: true,
        directModeFallbackMode: 'slowdown' as const,
        directModeSlowdownDelayMs: 0,
        directModeAggregateMaxPoints: 50,
        directModeMaxIdentifiers: 3,
      }

      // 3 distinct identifiers fill the cardinality table
      for (let i = 1; i <= 3; i += 1) {
        expect((await checkAuthRateLimit({ ...options, compoundIdentifier: `id-${i}@example.test` })).error).toBeNull()
      }

      // Already-tracked identifier continues to work
      expect((await checkAuthRateLimit({ ...options, compoundIdentifier: 'id-1@example.test' })).error).toBeNull()

      // 4th unseen identifier is rejected with 429 BEFORE allocating a bucket in the rate limiter store
      const rejected = await checkAuthRateLimit({ ...options, compoundIdentifier: 'unseen-4@example.test' })
      expect(rejected.error?.status).toBe(429)
      expect(rejected.error?.headers.get('X-RateLimit-Limit')).toBe('3')
      expect(rejected.compoundKey).toBeNull()
      expect(await service.get('global:hash_unseen-4@example.test', options.compoundConfig)).toBeNull()

      // Returning browser with a valid signed om_rl_client cookie bypasses anonymous direct-mode cardinality cap
      const validToken = createAuthRateLimitClientToken('returning@example.test')!
      const returningReq = new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { cookie: `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${validToken}` },
      })
      const returningRes = await checkAuthRateLimit({ ...options, req: returningReq, compoundIdentifier: 'returning@example.test' })
      expect(returningRes.error).toBeNull()
    } finally {
      await service.destroy()
    }
  })

  it('keeps returning browsers with valid om_rl_client cookie isolated from slowdown bursts while blocking forged cookies', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>('@open-mercato/shared/lib/ratelimit/service')
    const { checkRateLimit: checkWithRealLimiter } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>('@open-mercato/shared/lib/ratelimit/helpers')
    const service = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'slowdown-cookie', trustProxyDepth: 0 })
    const accountConfig: RateLimitConfig = { points: 2, duration: 300, keyPrefix: 'login-account' }
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(checkWithRealLimiter)

    try {
      const baseOptions = {
        ipConfig: { ...ipConfig, points: 1 },
        compoundConfig: { ...compoundConfig, points: 5 },
        accountConfig,
        isolateByIdentifierWithoutTrustedIp: true,
        useSignedClientCookieWithoutTrustedIp: true,
        bypassAccountLimitWithSignedClientCookie: true,
        directModeFallbackMode: 'slowdown' as const,
        directModeSlowdownDelayMs: 300,
      }
      // Exhaust shared global burst threshold
      expect((await checkAuthRateLimit({ ...baseOptions, req: makeRequest(), compoundIdentifier: 'noise@example.test' })).error).toBeNull()

      const validToken = createAuthRateLimitClientToken('staff@example.test')!
      const validReq = new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { cookie: `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${validToken}` },
      })
      const start = Date.now()
      const validRes = await checkAuthRateLimit({ ...baseOptions, req: validReq, compoundIdentifier: 'staff@example.test' })
      expect(validRes.error).toBeNull()
      // Returning browser with valid cookie does NOT wait for direct-mode slowdown
      expect(Date.now() - start).toBeLessThan(150)

      // Forged cookie falls back to anonymous global:<emailHash> bucket and is still subject to slowdown & per-account limits
      const forgedReq = new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { cookie: `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=v1.${'1'.repeat(32)}.${'2'.repeat(64)}` },
      })
      const forgedRes = await checkAuthRateLimit({
        ...baseOptions,
        directModeSlowdownDelayMs: 0,
        req: forgedReq,
        compoundIdentifier: 'staff@example.test',
      })
      expect(forgedRes.compoundKey).toBe('global:hash_staff@example.test')
    } finally {
      await service.destroy()
    }
  })

  it('fails open without slowdown when shared burst consume throws or degrades with requireShared=false', async () => {
    const consume = jest.fn()
      .mockRejectedValueOnce(new Error('transient store failure'))
      .mockResolvedValueOnce({ allowed: true, remainingPoints: 20, msBeforeNext: 0, consumedPoints: 0, degraded: true })
    mockGetCachedRateLimiterService.mockReturnValue({
      ...makeFakeService({ trustProxyDepth: 0 }),
      consume,
    })
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockResolvedValue(null)

    const baseOptions = {
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'user@example.test',
      isolateByIdentifierWithoutTrustedIp: true,
      directModeFallbackMode: 'slowdown' as const,
      directModeSlowdownDelayMs: 200,
    }
    const thrownRes = await checkAuthRateLimit(baseOptions)
    expect(thrownRes).toEqual({ error: null, compoundKey: 'global:hash_user@example.test' })

    const degradedRes = await checkAuthRateLimit(baseOptions)
    expect(degradedRes).toEqual({ error: null, compoundKey: 'global:hash_user@example.test' })
    expect(consume).toHaveBeenCalledTimes(2)
  })

  it('does not skip compoundConfig on trusted IP when ipCheck is untrusted-only even if configs match', async () => {
    const sameConfig: RateLimitConfig = { points: 5, duration: 300, keyPrefix: 'same-config' }
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
    mockGetClientIp.mockReturnValue('198.51.100.8')
    mockCheckRateLimit.mockResolvedValue(null)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig: sameConfig,
      compoundConfig: sameConfig,
      compoundIdentifier: 'token-xyz',
      ipCheck: 'untrusted-only',
    })

    expect(result).toEqual({ error: null, compoundKey: '198.51.100.8:hash_token-xyz' })
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
    expect(mockCheckRateLimit).toHaveBeenCalledWith(expect.anything(), sameConfig, '198.51.100.8:hash_token-xyz', expect.any(String))
  })

  it('avoids duplicate key checks when ipConfig and compoundConfig are identical (e.g. reset-confirm token isolation)', async () => {
    const tokenConfig: RateLimitConfig = { points: 5, duration: 300, keyPrefix: 'reset-confirm' }
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
    mockGetClientIp.mockReturnValue('198.51.100.7')
    mockCheckRateLimit.mockResolvedValue(null)

    const trustedResult = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig: tokenConfig,
      compoundConfig: tokenConfig,
      compoundIdentifier: 'token-abc',
      isolateByIdentifierWithoutTrustedIp: true,
      directModeFallbackMode: 'slowdown',
      directModeSlowdownDelayMs: 0,
    })

    expect(trustedResult).toEqual({ error: null, compoundKey: null })
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
    expect(mockCheckRateLimit).toHaveBeenCalledWith(expect.anything(), tokenConfig, '198.51.100.7', expect.any(String))
  })

  it('still consumes the fallback quota when its preliminary read fails', async () => {
    const limited = NextResponse.json({ error: 'Too many requests' }, { status: 429 })
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({
      get: jest.fn().mockRejectedValue(new Error('[internal] Quota read unavailable')),
    }))
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockImplementation(async (_service, _config, key: string) => key === 'global' ? limited : null)

    const result = await checkAuthRateLimit({
      req: makeRequest(), ipConfig, compoundConfig, compoundIdentifier: 'user@example.test', isolateByIdentifierWithoutTrustedIp: true,
    })

    expect(result.error).toBe(limited)
    expect(mockCheckRateLimit).toHaveBeenLastCalledWith(expect.anything(), ipConfig, 'global', expect.any(String))
  })

  it('consumes the fallback quota only once when an exhausted window resets', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({
      get: jest.fn().mockResolvedValue({ allowed: false }),
    }))
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockResolvedValue(null)

    const result = await checkAuthRateLimit({
      req: makeRequest(), ipConfig, compoundConfig, compoundIdentifier: 'user@example.test', isolateByIdentifierWithoutTrustedIp: true,
    })

    expect(result.error).toBeNull()
    expect(mockCheckRateLimit.mock.calls.map(([, config, key]) => [config, key])).toEqual([
      [ipConfig, 'global'],
      [compoundConfig, 'global:hash_user@example.test'],
    ])
  })

  it('retains the endpoint fallback when an opted-in request has no identifier', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 0 }))
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockResolvedValue(null)

    await checkAuthRateLimit({
      req: makeRequest(), ipConfig, compoundConfig, isolateByIdentifierWithoutTrustedIp: true,
    })

    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
    expect(mockCheckRateLimit).toHaveBeenCalledWith(expect.anything(), ipConfig, 'global', expect.any(String))
  })

  it('returns IP-only error when IP rate limit is exceeded', async () => {
    const errorResponse = NextResponse.json({ error: 'Too many requests' }, { status: 429 })
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService())
    mockGetClientIp.mockReturnValue('1.2.3.4')
    mockCheckRateLimit.mockResolvedValue(errorResponse)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'user@example.com',
    })

    expect(result.error).toBe(errorResponse)
    expect(result.compoundKey).toBeNull()
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      ipConfig,
      '1.2.3.4',
      expect.any(String),
    )
  })

  it('returns compound error when compound rate limit is exceeded', async () => {
    const compoundError = NextResponse.json({ error: 'Too many requests' }, { status: 429 })
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService())
    mockGetClientIp.mockReturnValue('1.2.3.4')
    mockCheckRateLimit
      .mockResolvedValueOnce(null) // IP layer passes
      .mockResolvedValueOnce(compoundError) // compound layer fails

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'user@example.com',
    })

    expect(result.error).toBe(compoundError)
    expect(result.compoundKey).toBe('1.2.3.4:hash_user@example.com')
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(2)
  })

  it('returns { error: null, compoundKey } when both layers pass', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService())
    mockGetClientIp.mockReturnValue('10.0.0.1')
    mockCheckRateLimit.mockResolvedValue(null)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'test@acme.com',
      isolateByIdentifierWithoutTrustedIp: true,
    })

    expect(result.error).toBeNull()
    expect(result.compoundKey).toBe('10.0.0.1:hash_test@acme.com')
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(2)
  })

  it('runs IP-only mode when no compoundConfig is provided', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService())
    mockGetClientIp.mockReturnValue('1.2.3.4')
    mockCheckRateLimit.mockResolvedValue(null)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
    })

    expect(result.error).toBeNull()
    expect(result.compoundKey).toBeNull()
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
    expect(mockComputeEmailHash).not.toHaveBeenCalled()
  })

  it('fails open when checkRateLimit throws an exception', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService())
    mockGetClientIp.mockReturnValue('1.2.3.4')
    mockCheckRateLimit.mockRejectedValue(new Error('Redis connection lost'))

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'user@example.com',
    })

    expect(result.error).toBeNull()
    expect(result.compoundKey).toBeNull()
  })

  it('uses computeEmailHash for the compound key, not raw email', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService())
    mockGetClientIp.mockReturnValue('5.5.5.5')
    mockCheckRateLimit.mockResolvedValue(null)
    mockComputeEmailHash.mockReturnValue('sha256abc')

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'sensitive@example.com',
    })

    expect(mockComputeEmailHash).toHaveBeenCalledWith('sensitive@example.com')
    expect(result.compoundKey).toBe('5.5.5.5:sha256abc')
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      compoundConfig,
      '5.5.5.5:sha256abc',
      expect.any(String),
    )
  })

  it('isolates direct-mode buckets using a valid email-bound om_rl_client cookie', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 0 }))
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockResolvedValue(null)

    const token = createAuthRateLimitClientToken('user@example.com')
    expect(token).toBeTruthy()
    const clientId = token!.split('.')[1]
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { cookie: `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${token}` },
    })

    const result = await checkAuthRateLimit({
      req,
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'user@example.com',
      isolateByIdentifierWithoutTrustedIp: true,
      useSignedClientCookieWithoutTrustedIp: true,
    })

    expect(result).toEqual({
      error: null,
      compoundKey: `client:${clientId}:hash_user@example.com`,
    })
    expect(mockCheckRateLimit.mock.calls.map(([, config, key]) => [config, key])).toEqual([
      [ipConfig, `identifier:client:${clientId}:hash_user@example.com`],
      [compoundConfig, `client:${clientId}:hash_user@example.com`],
    ])
  })

  it('ignores forged, malformed, or wrong-email om_rl_client cookies and falls back to global:<emailHash>', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 0 }))
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockResolvedValue(null)

    const otherUserToken = createAuthRateLimitClientToken('attacker@example.com')!
    const forgedToken = `v1.${'a'.repeat(32)}.${'b'.repeat(64)}`

    for (const cookieValue of [otherUserToken, forgedToken, 'garbage']) {
      mockCheckRateLimit.mockClear()
      const req = new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { cookie: `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${cookieValue}` },
      })

      const result = await checkAuthRateLimit({
        req,
        ipConfig,
        compoundConfig,
        compoundIdentifier: 'victim@example.com',
        isolateByIdentifierWithoutTrustedIp: true,
        useSignedClientCookieWithoutTrustedIp: true,
      })

      expect(result).toEqual({
        error: null,
        compoundKey: 'global:hash_victim@example.com',
      })
      expect(mockCheckRateLimit.mock.calls.map(([, config, key]) => [config, key])).toEqual([
        [compoundConfig, 'global:hash_victim@example.com'],
        [ipConfig, 'global'],
      ])
    }
  })

  it('ignores om_rl_client cookie when a trusted client IP is present', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
    mockGetClientIp.mockReturnValue('203.0.113.5')
    mockCheckRateLimit.mockResolvedValue(null)

    const token = createAuthRateLimitClientToken('user@example.com')!
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { cookie: `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${token}` },
    })

    const result = await checkAuthRateLimit({
      req,
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'user@example.com',
      isolateByIdentifierWithoutTrustedIp: true,
      useSignedClientCookieWithoutTrustedIp: true,
    })

    expect(result.error).toBeNull()
    expect(result.compoundKey).toBe('203.0.113.5:hash_user@example.com')
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(2)
  })

  it('charges a trusted staff address once across preflight and identifier checks', async () => {
    const service = makeFakeService()
    mockGetCachedRateLimiterService.mockReturnValue(service)
    mockGetClientIp.mockReturnValue('192.0.2.1')
    mockCheckRateLimit.mockResolvedValue(null)
    const req = makeRequest()

    await checkAuthRateLimit({ req, ipConfig, ipCheck: 'trusted-only' })
    const result = await checkAuthRateLimit({
      req, ipConfig, compoundConfig, compoundIdentifier: 'user@example.test',
      isolateByIdentifierWithoutTrustedIp: true, ipCheck: 'untrusted-only',
    })

    expect(result.error).toBeNull()
    expect(service.get).not.toHaveBeenCalled()
    expect(mockCheckRateLimit.mock.calls.map(([, config, key]) => [config, key])).toEqual([
      [ipConfig, '192.0.2.1'],
      [compoundConfig, '192.0.2.1:hash_user@example.test'],
    ])
  })

  it('logs a one-time warning in production when trustProxyDepth is 0', async () => {
    const originalNodeEnv = process.env.NODE_ENV
    try {
      ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
      mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 0 }))
      mockGetClientIp.mockReturnValue(null)
      mockCheckRateLimit.mockResolvedValue(null)

      await checkAuthRateLimit({ req: makeRequest(), ipConfig })
      await checkAuthRateLimit({ req: makeRequest(), ipConfig })

      expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('RATE_LIMIT_TRUST_PROXY_DEPTH'),
        expect.objectContaining({
          code: 'auth.rate_limit_trust_proxy_depth_zero',
          trustProxyDepth: 0,
        }),
      )
    } finally {
      ;(process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv
    }
  })

  it('does not log the trustProxyDepth=0 warning outside production or when trustProxyDepth > 0', async () => {
    const originalNodeEnv = process.env.NODE_ENV
    try {
      ;(process.env as Record<string, string | undefined>).NODE_ENV = 'test'
      mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 0 }))
      mockGetClientIp.mockReturnValue(null)
      mockCheckRateLimit.mockResolvedValue(null)

      await checkAuthRateLimit({ req: makeRequest(), ipConfig })
      expect(mockLoggerWarn).not.toHaveBeenCalled()

      ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
      mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
      mockGetClientIp.mockReturnValue('203.0.113.10')

      await checkAuthRateLimit({ req: makeRequest(), ipConfig })
      expect(mockLoggerWarn).not.toHaveBeenCalled()
    } finally {
      ;(process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv
    }
  })

  it('enforces optional per-account limit after compound limit and returns accountKey', async () => {
    const accountConfig: RateLimitConfig = { points: 15, duration: 300, blockDuration: 60, keyPrefix: 'login-account' }
    const accountError = NextResponse.json({ error: 'Too many requests' }, { status: 429 })
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
    mockGetClientIp.mockReturnValue('2001:db8:1:2::')
    mockCheckRateLimit
      .mockResolvedValueOnce(null) // IP layer passes
      .mockResolvedValueOnce(null) // compound layer passes
      .mockResolvedValueOnce(accountError) // account layer fails

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      accountConfig,
      compoundIdentifier: 'staff@example.com',
    })

    expect(result).toEqual({
      error: accountError,
      compoundKey: '2001:db8:1:2:::hash_staff@example.com',
      accountKey: 'hash_staff@example.com',
    })
    expect(mockCheckRateLimit.mock.calls.map(([, config, key]) => [config, key])).toEqual([
      [ipConfig, '2001:db8:1:2::'],
      [compoundConfig, '2001:db8:1:2:::hash_staff@example.com'],
      [accountConfig, 'hash_staff@example.com'],
    ])
  })

  it('does not consume accountConfig when compoundConfig already rejected the request', async () => {
    const accountConfig: RateLimitConfig = { points: 15, duration: 300, blockDuration: 60, keyPrefix: 'login-account' }
    const compoundError = NextResponse.json({ error: 'Too many requests' }, { status: 429 })
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
    mockGetClientIp.mockReturnValue('2001:db8:1:2::')
    mockCheckRateLimit
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(compoundError)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      accountConfig,
      compoundIdentifier: 'staff@example.com',
    })

    expect(result.error).toBe(compoundError)
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(2)
  })

  it('bypasses accountConfig for a returning browser presenting a valid email-bound om_rl_client cookie', async () => {
    const accountConfig: RateLimitConfig = { points: 15, duration: 300, blockDuration: 60, keyPrefix: 'login-account' }
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
    mockGetClientIp.mockReturnValue('203.0.113.55')
    mockCheckRateLimit.mockResolvedValue(null)

    const token = createAuthRateLimitClientToken('staff@example.com')!
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { cookie: `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${token}` },
    })

    const result = await checkAuthRateLimit({
      req,
      ipConfig,
      compoundConfig,
      accountConfig,
      compoundIdentifier: 'staff@example.com',
      bypassAccountLimitWithSignedClientCookie: true,
    })

    expect(result).toEqual({
      error: null,
      compoundKey: '203.0.113.55:hash_staff@example.com',
      accountKey: 'hash_staff@example.com',
    })
    expect(mockCheckRateLimit.mock.calls.map(([, config, key]) => [config, key])).toEqual([
      [ipConfig, '203.0.113.55'],
      [compoundConfig, '203.0.113.55:hash_staff@example.com'],
    ])
  })

  it('still enforces accountConfig when om_rl_client cookie is forged or bound to another email', async () => {
    const accountConfig: RateLimitConfig = { points: 15, duration: 300, blockDuration: 60, keyPrefix: 'login-account' }
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
    mockGetClientIp.mockReturnValue('203.0.113.55')
    mockCheckRateLimit.mockResolvedValue(null)

    const otherToken = createAuthRateLimitClientToken('attacker@example.com')!
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { cookie: `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${otherToken}` },
    })

    const result = await checkAuthRateLimit({
      req,
      ipConfig,
      compoundConfig,
      accountConfig,
      compoundIdentifier: 'victim@example.com',
      bypassAccountLimitWithSignedClientCookie: true,
    })

    expect(result.error).toBeNull()
    expect(mockCheckRateLimit.mock.calls.map(([, config, key]) => [config, key])).toEqual([
      [ipConfig, '203.0.113.55'],
      [compoundConfig, '203.0.113.55:hash_victim@example.com'],
      [accountConfig, 'hash_victim@example.com'],
    ])
  })

  it('skips compound and account buckets for whitespace-only identifiers', async () => {
    const accountConfig: RateLimitConfig = { points: 15, duration: 300, blockDuration: 60, keyPrefix: 'login-account' }
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
    mockGetClientIp.mockReturnValue('203.0.113.55')
    mockCheckRateLimit.mockResolvedValue(null)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      accountConfig,
      compoundIdentifier: '   ',
    })

    expect(result).toEqual({ error: null, compoundKey: null, accountKey: null })
    expect(mockComputeEmailHash).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
  })

  it('propagates requireShared to accountConfig and returns 503 when degraded', async () => {
    const accountConfig: RateLimitConfig = { points: 15, duration: 300, blockDuration: 60, keyPrefix: 'login-account' }
    const outage = NextResponse.json({ error: 'Unavailable' }, { status: 503 })
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
    mockGetClientIp.mockReturnValue('203.0.113.55')
    mockCheckRateLimit
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(outage)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      requireShared: true,
      ipConfig,
      compoundConfig,
      accountConfig,
      compoundIdentifier: 'staff@example.com',
    })

    expect(result.error?.status).toBe(503)
    expect(mockCheckRateLimit).toHaveBeenNthCalledWith(
      3,
      expect.anything(),
      expect.objectContaining({ ...accountConfig, requireShared: true }),
      'hash_staff@example.com',
      expect.any(String),
      expect.objectContaining({ failClosed: true }),
    )
  })
})

describe('resetAuthRateLimit', () => {
  it('calls rateLimiterService.delete with correct args', async () => {
    const deleteFn = jest.fn().mockResolvedValue(undefined)
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ delete: deleteFn }))

    await resetAuthRateLimit('1.2.3.4:hash_user', compoundConfig)

    expect(deleteFn).toHaveBeenCalledWith('1.2.3.4:hash_user', compoundConfig)
  })

  it('is a no-op when service is null', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(null)

    await expect(resetAuthRateLimit('key', compoundConfig)).resolves.toBeUndefined()
  })

  it('swallows exceptions and never throws', async () => {
    const deleteFn = jest.fn().mockRejectedValue(new Error('Redis down'))
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ delete: deleteFn }))

    await expect(resetAuthRateLimit('key', compoundConfig)).resolves.toBeUndefined()
  })
})
