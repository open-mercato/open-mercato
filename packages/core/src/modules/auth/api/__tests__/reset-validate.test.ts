/** @jest-environment node */
const mockIsPasswordResetTokenValid = jest.fn()
const mockCheckAuthRateLimit = jest.fn()
const mockTranslate = jest.fn((key: string, fallback?: string) =>
  key === 'auth.login.errors.generic' ? 'Wystąpił błąd. Spróbuj ponownie.' : fallback ?? '',
)
let mockRateLimiterService: unknown = null

const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'authService') {
      return { isPasswordResetTokenValid: mockIsPasswordResetTokenValid }
    }
    return null
  }),
}

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: () => mockRateLimiterService,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: mockTranslate })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn((args: unknown) => mockCheckAuthRateLimit(args)),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/config', () => ({
  readEndpointRateLimitConfig: jest.fn((_prefix: string, defaults: Record<string, unknown>) => ({ ...defaults })),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers'),
  rateLimitErrorSchema: {},
}))

import { POST } from '@open-mercato/core/modules/auth/api/reset/validate'

function makeValidateRequest(token: string): Request {
  const body = new URLSearchParams()
  body.set('token', token)
  return new Request('https://app.example.com/api/auth/reset/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })
}

describe('POST /api/auth/reset/validate', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCheckAuthRateLimit.mockResolvedValue({ error: null })
  })

  test('reports a live token as valid without consuming it', async () => {
    mockIsPasswordResetTokenValid.mockResolvedValue(true)

    const res = await POST(makeValidateRequest('reset-token-1'))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, valid: true })
    expect(mockIsPasswordResetTokenValid).toHaveBeenCalledWith('reset-token-1')
  })

  test('reports a used or expired token as invalid so the page can render a terminal state', async () => {
    mockIsPasswordResetTokenValid.mockResolvedValue(false)

    const res = await POST(makeValidateRequest('reset-token-1'))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, valid: false })
  })

  test('treats a malformed token as invalid without hitting the auth service', async () => {
    const res = await POST(makeValidateRequest('short'))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, valid: false })
    expect(mockIsPasswordResetTokenValid).not.toHaveBeenCalled()
  })

  test('never distinguishes unknown, used, and expired tokens in the response body', async () => {
    mockIsPasswordResetTokenValid.mockResolvedValue(false)

    const res = await POST(makeValidateRequest('reset-token-1'))
    const body = await res.json()

    expect(Object.keys(body).sort()).toEqual(['ok', 'valid'])
  })

  test('rate limits before touching the auth service', async () => {
    const rateLimited = new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429 })
    mockCheckAuthRateLimit.mockResolvedValue({ error: rateLimited })

    const res = await POST(makeValidateRequest('reset-token-1'))

    expect(res.status).toBe(429)
    expect(mockIsPasswordResetTokenValid).not.toHaveBeenCalled()
  })

  test('at trustProxyDepth=0, invented-token probes do not lock out validating a genuine reset link (#14949)', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>(
      '@open-mercato/shared/lib/ratelimit/service',
    )
    const actual = jest.requireActual<typeof import('@open-mercato/core/modules/auth/lib/rateLimitCheck')>(
      '@open-mercato/core/modules/auth/lib/rateLimitCheck',
    )
    const originalEnv = process.env
    process.env = {
      ...originalEnv,
      OM_INTEGRATION_TEST: 'false',
      OM_TEST_AUTH_RATE_LIMIT_MODE: '',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_DIRECT_MODE_SLOWDOWN_MS: '0',
    }
    mockRateLimiterService = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'reset-validate-depth0-test',
      trustProxyDepth: 0,
    })
    mockCheckAuthRateLimit.mockImplementation((args: Parameters<typeof actual.checkAuthRateLimit>[0]) =>
      actual.checkAuthRateLimit(args),
    )
    mockIsPasswordResetTokenValid.mockImplementation(async (token: string) => token === 'genuine-validate-token-123456')

    try {
      for (let i = 0; i < 12; i += 1) {
        const res = await POST(makeValidateRequest(`invented-validate-${i}-aaaaaa`))
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ ok: true, valid: false })
      }

      const genuineRes = await POST(makeValidateRequest('genuine-validate-token-123456'))
      expect(genuineRes.status).toBe(200)
      expect(await genuineRes.json()).toEqual({ ok: true, valid: true })

      // Same token still hits 429 on attempt #11
      const repeatedToken = 'repeated-validate-token-99999'
      for (let i = 0; i < 10; i += 1) {
        expect((await POST(makeValidateRequest(repeatedToken))).status).toBe(200)
      }
      expect((await POST(makeValidateRequest(repeatedToken))).status).toBe(429)

      // Oversized payload returns 413 and malformed Content-Type degrades cleanly without 500
      const huge = new Request('https://app.example.com/api/auth/reset/validate', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `token=${'a'.repeat(17 * 1024)}`,
      })
      const tooLargeResponse = await POST(huge)
      expect(tooLargeResponse.status).toBe(413)
      expect(await tooLargeResponse.json()).toEqual({ ok: false, error: 'Wystąpił błąd. Spróbuj ponownie.' })
      expect(mockTranslate).toHaveBeenCalledWith('auth.login.errors.generic')

      const malformed = new Request('https://app.example.com/api/auth/reset/validate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'abc' }),
      })
      const malformedRes = await POST(malformed)
      expect([200, 429]).toContain(malformedRes.status)
    } finally {
      await (mockRateLimiterService as { destroy: () => Promise<void> }).destroy()
      mockRateLimiterService = null
      process.env = originalEnv
    }
  })

  test('at trustProxyDepth=0, empty-token floods hit 429 on attempt #11 without locking out a genuine token', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>(
      '@open-mercato/shared/lib/ratelimit/service',
    )
    const actual = jest.requireActual<typeof import('@open-mercato/core/modules/auth/lib/rateLimitCheck')>(
      '@open-mercato/core/modules/auth/lib/rateLimitCheck',
    )
    const originalEnv = process.env
    process.env = {
      ...originalEnv,
      OM_INTEGRATION_TEST: 'false',
      OM_TEST_AUTH_RATE_LIMIT_MODE: '',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_DIRECT_MODE_SLOWDOWN_MS: '0',
    }
    mockRateLimiterService = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'reset-validate-empty-test',
      trustProxyDepth: 0,
    })
    mockCheckAuthRateLimit.mockImplementation((args: Parameters<typeof actual.checkAuthRateLimit>[0]) =>
      actual.checkAuthRateLimit(args),
    )
    mockIsPasswordResetTokenValid.mockResolvedValue(true)

    try {
      for (let i = 0; i < 10; i += 1) {
        expect((await POST(makeValidateRequest(''))).status).toBe(200)
      }
      expect((await POST(makeValidateRequest(''))).status).toBe(429)
      expect((await POST(makeValidateRequest('genuine-validate-token-after-empty'))).status).toBe(200)
    } finally {
      await (mockRateLimiterService as { destroy: () => Promise<void> }).destroy()
      mockRateLimiterService = null
      process.env = originalEnv
    }
  })

  test('at trustProxyDepth=1, trusted-IP limit blocks attempt #11 from the same IP across distinct tokens', async () => {
    const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>(
      '@open-mercato/shared/lib/ratelimit/service',
    )
    const actual = jest.requireActual<typeof import('@open-mercato/core/modules/auth/lib/rateLimitCheck')>(
      '@open-mercato/core/modules/auth/lib/rateLimitCheck',
    )
    const originalEnv = process.env
    process.env = {
      ...originalEnv,
      OM_INTEGRATION_TEST: 'false',
      OM_TEST_AUTH_RATE_LIMIT_MODE: '',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_DIRECT_MODE_SLOWDOWN_MS: '0',
    }
    mockRateLimiterService = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'reset-validate-depth1-test',
      trustProxyDepth: 1,
    })
    mockCheckAuthRateLimit.mockImplementation((args: Parameters<typeof actual.checkAuthRateLimit>[0]) =>
      actual.checkAuthRateLimit(args),
    )
    mockIsPasswordResetTokenValid.mockResolvedValue(false)

    const makeIpRequest = (token: string, ip: string) => {
      const body = new URLSearchParams({ token })
      return new Request('https://app.example.com/api/auth/reset/validate', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': ip,
        },
        body: body.toString(),
      })
    }

    try {
      for (let i = 0; i < 10; i += 1) {
        expect((await POST(makeIpRequest(`distinct-validate-${i}-aaaa`, '198.51.100.33'))).status).toBe(200)
      }
      const eleventh = await POST(makeIpRequest('distinct-validate-10-aaaa', '198.51.100.33'))
      expect(eleventh.status).toBe(429)
      expect(eleventh.headers.get('X-RateLimit-Limit')).toBe('10')

      // Another trusted IP is unaffected
      expect((await POST(makeIpRequest('distinct-validate-11-aaaa', '203.0.113.44'))).status).toBe(200)
    } finally {
      await (mockRateLimiterService as { destroy: () => Promise<void> }).destroy()
      mockRateLimiterService = null
      process.env = originalEnv
    }
  })
})
