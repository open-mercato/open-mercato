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
  rateLimitUnavailableResponse: (message = 'Service temporarily unavailable. Please try again later.') =>
    NextResponse.json({ error: message }, { status: 503 }),
  RATE_LIMIT_FALLBACK_KEY: 'global',
  RATE_LIMIT_ERROR_KEY: 'api.errors.rateLimit',
  RATE_LIMIT_ERROR_FALLBACK: 'Too many requests. Please try again later.',
  RATE_LIMIT_UNAVAILABLE_KEY: 'api.errors.rateLimitUnavailable',
  RATE_LIMIT_UNAVAILABLE_FALLBACK: 'Service temporarily unavailable. Please try again later.',
}))

const mockLoggerWarn = jest.fn()
jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: jest.fn(() => ({
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(),
  })),
}))

const mockComputeEmailHash = jest.fn()
jest.mock('@open-mercato/core/modules/auth/lib/emailHash', () => ({
  computeEmailHash: (...args: unknown[]) => mockComputeEmailHash(...args),
}))

import {
  checkAuthRateLimit,
  consumeAuthCompoundRateLimit,
  resetAuthRateLimit,
  resetTrustProxyDepthWarning,
} from '@open-mercato/core/modules/auth/lib/rateLimitCheck'

const ipConfig: RateLimitConfig = { points: 20, duration: 60, blockDuration: 60, keyPrefix: 'login-ip' }
const compoundConfig: RateLimitConfig = { points: 5, duration: 60, blockDuration: 60, keyPrefix: 'login' }

function makeRequest(): Request {
  return new Request('http://localhost/api/auth/login', { method: 'POST' })
}

function makeFakeService(overrides?: Partial<{ trustProxyDepth: number; delete: jest.Mock }>) {
  return {
    trustProxyDepth: overrides?.trustProxyDepth ?? 1,
    delete: overrides?.delete ?? jest.fn(),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  resetTrustProxyDepthWarning()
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

  it('scopes both limits to the identifier without a trusted client address', async () => {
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
      [ipConfig, 'identifier:global:hash_first@example.com'],
      [compoundConfig, 'global:hash_first@example.com'],
      [ipConfig, 'identifier:global:hash_second@example.com'],
      [compoundConfig, 'global:hash_second@example.com'],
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

  it('defers compound check without a trusted client IP when deferCompoundWithoutTrustedIp is true', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 0 }))
    mockGetClientIp.mockReturnValue(null)
    mockCheckRateLimit.mockResolvedValue(null)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'user@example.com',
      isolateByIdentifierWithoutTrustedIp: true,
      deferCompoundWithoutTrustedIp: true,
    })

    expect(result).toEqual({
      error: null,
      compoundKey: 'global:hash_user@example.com',
      compoundDeferred: true,
    })
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      ipConfig,
      'identifier:global:hash_user@example.com',
      expect.any(String),
    )
  })

  it('still enforces compound check pre-auth when a trusted client IP is present even if deferCompoundWithoutTrustedIp is true', async () => {
    const compoundError = NextResponse.json({ error: 'Too many requests' }, { status: 429 })
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 1 }))
    mockGetClientIp.mockReturnValue('203.0.113.5')
    mockCheckRateLimit
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(compoundError)

    const result = await checkAuthRateLimit({
      req: makeRequest(),
      ipConfig,
      compoundConfig,
      compoundIdentifier: 'user@example.com',
      isolateByIdentifierWithoutTrustedIp: true,
      deferCompoundWithoutTrustedIp: true,
    })

    expect(result.error).toBe(compoundError)
    expect(result.compoundKey).toBe('203.0.113.5:hash_user@example.com')
    expect(result.compoundDeferred).toBeUndefined()
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(2)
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
})

describe('consumeAuthCompoundRateLimit', () => {
  it('returns null when the compound bucket allows the failed attempt', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 0 }))
    mockCheckRateLimit.mockResolvedValue(null)

    const error = await consumeAuthCompoundRateLimit({
      compoundKey: 'global:hash_user@example.com',
      compoundConfig,
    })

    expect(error).toBeNull()
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      compoundConfig,
      'global:hash_user@example.com',
      expect.any(String),
    )
  })

  it('returns the 429 response when the deferred compound bucket is exhausted', async () => {
    const limited = NextResponse.json({ error: 'Too many requests' }, { status: 429 })
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 0 }))
    mockCheckRateLimit.mockResolvedValue(limited)

    const error = await consumeAuthCompoundRateLimit({
      compoundKey: 'global:hash_user@example.com',
      compoundConfig,
    })

    expect(error).toBe(limited)
  })

  it('fails closed with 503 when requireShared is true and the limiter service is missing', async () => {
    const originalEnabled = process.env.RATE_LIMIT_ENABLED
    try {
      process.env.RATE_LIMIT_ENABLED = 'true'
      mockGetCachedRateLimiterService.mockReturnValue(null)

      const error = await consumeAuthCompoundRateLimit({
        compoundKey: 'global:hash_user@example.com',
        compoundConfig,
        requireShared: true,
      })

      expect(error?.status).toBe(503)
    } finally {
      if (originalEnabled === undefined) delete process.env.RATE_LIMIT_ENABLED
      else process.env.RATE_LIMIT_ENABLED = originalEnabled
    }
  })

  it('fails open when requireShared is false and checkRateLimit throws', async () => {
    mockGetCachedRateLimiterService.mockReturnValue(makeFakeService({ trustProxyDepth: 0 }))
    mockCheckRateLimit.mockRejectedValue(new Error('store offline'))

    const error = await consumeAuthCompoundRateLimit({
      compoundKey: 'global:hash_user@example.com',
      compoundConfig,
    })

    expect(error).toBeNull()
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
