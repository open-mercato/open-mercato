/** @jest-environment node */
const mockConfirmPasswordReset = jest.fn()
const mockCheckAuthRateLimit = jest.fn()
const mockTranslate = jest.fn((key: string, fallback?: string) =>
  key === 'auth.login.errors.generic' ? 'Wystąpił błąd. Spróbuj ponownie.' : fallback ?? '',
)
const mockEmitAuthEvent = jest.fn(async (_eventId: string, _payload: Record<string, unknown>, _options?: Record<string, unknown>) => undefined)
const mockNotificationCreate = jest.fn(async () => undefined)
let mockRateLimiterService: unknown = null

const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'authService') {
      return { confirmPasswordReset: mockConfirmPasswordReset }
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

jest.mock('@open-mercato/core/modules/notifications/lib/notificationBuilder', () => ({
  buildNotificationFromType: jest.fn(() => ({})),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: jest.fn(() => ({ create: mockNotificationCreate })),
}))

jest.mock('@open-mercato/core/modules/auth/notifications', () => ({
  __esModule: true,
  default: [],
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

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: (eventId: string, payload: Record<string, unknown>, options?: Record<string, unknown>) =>
    mockEmitAuthEvent(eventId, payload, options),
}))

import { POST } from '@open-mercato/core/modules/auth/api/reset/confirm'

function makeConfirmRequest(extraFields: Record<string, string> = {}): Request {
  const body = new URLSearchParams()
  body.set('token', 'reset-token-1')
  body.set('password', 'Str0ng-Passw0rd!')
  for (const [key, value] of Object.entries(extraFields)) body.set(key, value)
  return new Request('https://app.example.com/api/auth/reset/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })
}

describe('POST /api/auth/reset/confirm — auth.password.reset.completed event', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCheckAuthRateLimit.mockResolvedValue({ error: null })
    mockConfirmPasswordReset.mockResolvedValue({
      id: 'user-1',
      email: 'staff@example.com',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  test('emits the event after the password has been replaced', async () => {
    const res = await POST(makeConfirmRequest())

    expect(res.status).toBe(200)
    expect(mockEmitAuthEvent).toHaveBeenCalledWith('auth.password.reset.completed', {
      id: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      at: expect.any(String),
    }, { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  test('identifies the user by id only, keeping the email out of the durable payload', async () => {
    await POST(makeConfirmRequest())

    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)
    const payload = mockEmitAuthEvent.mock.calls[0]?.[1] as Record<string, unknown>
    expect(payload).not.toHaveProperty('email')
    expect(JSON.stringify(payload)).not.toContain('staff@example.com')
  })

  test('does not emit when the token is invalid or expired', async () => {
    mockConfirmPasswordReset.mockResolvedValueOnce(null)

    const res = await POST(makeConfirmRequest())

    expect(res.status).toBe(400)
    expect(mockEmitAuthEvent).not.toHaveBeenCalled()
  })

  test('completes the reset even when the event bus rejects', async () => {
    mockEmitAuthEvent.mockRejectedValueOnce(new Error('event bus down'))

    const res = await POST(makeConfirmRequest())
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, redirect: '/login?tenant=tenant-1' })
  })
})

describe('POST /api/auth/reset/confirm — tenant continuity in the success redirect', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCheckAuthRateLimit.mockResolvedValue({ error: null })
    mockConfirmPasswordReset.mockResolvedValue({
      id: 'user-1',
      email: 'staff@example.com',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  test('sends a tenant-bound user back to the tenant login entry', async () => {
    const res = await POST(makeConfirmRequest())

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, redirect: '/login?tenant=tenant-1' })
  })

  test('leaves a tenantless user on the generic login page', async () => {
    mockConfirmPasswordReset.mockResolvedValueOnce({
      id: 'user-1',
      email: 'staff@example.com',
      tenantId: null,
      organizationId: null,
    })

    const res = await POST(makeConfirmRequest())

    expect(await res.json()).toEqual({ ok: true, redirect: '/login' })
  })

  test('encodes a tenant id that would otherwise alter the redirect', async () => {
    mockConfirmPasswordReset.mockResolvedValueOnce({
      id: 'user-1',
      email: 'staff@example.com',
      tenantId: 'a&b=c',
      organizationId: 'org-1',
    })

    const res = await POST(makeConfirmRequest())
    const { redirect } = await res.json() as { redirect: string }

    const parsed = new URL(redirect, 'https://app.example.com')
    expect(parsed.pathname).toBe('/login')
    expect([...parsed.searchParams.keys()]).toEqual(['tenant'])
    expect(parsed.searchParams.get('tenant')).toBe('a&b=c')
  })

  test('ignores a tenant supplied by the caller and uses the resolved user instead', async () => {
    const res = await POST(makeConfirmRequest({ tenant: 'forged-tenant' }))
    const body = await res.json() as { redirect: string }

    expect(body.redirect).toBe('/login?tenant=tenant-1')
    expect(body.redirect).not.toContain('forged-tenant')
  })

  test('returns no redirect at all for an invalid or expired token', async () => {
    mockConfirmPasswordReset.mockResolvedValueOnce(null)

    const res = await POST(makeConfirmRequest())
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body).toEqual({ ok: false, error: 'Invalid or expired token' })
  })
})

describe('POST /api/auth/reset/confirm — direct-mode per-token rate limiting (#14949)', () => {
  const { RateLimiterService } = jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/service')>(
    '@open-mercato/shared/lib/ratelimit/service',
  )
  let originalEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    originalEnv = process.env
    process.env = {
      ...originalEnv,
      OM_INTEGRATION_TEST: 'false',
      OM_TEST_AUTH_RATE_LIMIT_MODE: '',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_DIRECT_MODE_SLOWDOWN_MS: '0',
    }
    jest.clearAllMocks()
    const actual = jest.requireActual<typeof import('@open-mercato/core/modules/auth/lib/rateLimitCheck')>(
      '@open-mercato/core/modules/auth/lib/rateLimitCheck',
    )
    mockCheckAuthRateLimit.mockImplementation((args: Parameters<typeof actual.checkAuthRateLimit>[0]) =>
      actual.checkAuthRateLimit(args),
    )
  })

  afterEach(async () => {
    if (mockRateLimiterService && typeof (mockRateLimiterService as { destroy?: () => Promise<void> }).destroy === 'function') {
      await (mockRateLimiterService as { destroy: () => Promise<void> }).destroy()
    }
    mockRateLimiterService = null
    process.env = originalEnv
  })

  test('at trustProxyDepth=0, 5+ invented-token attempts do not lock out a genuine reset token', async () => {
    mockRateLimiterService = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'reset-confirm-depth0-test',
      trustProxyDepth: 0,
    })
    mockConfirmPasswordReset.mockImplementation(async (token: string) =>
      token === 'genuine-reset-token-1234567890'
        ? { id: 'user-1', email: 'staff@example.com', tenantId: 'tenant-1', organizationId: 'org-1' }
        : null,
    )

    // Stranger sends 5 attempts with invented tokens (same and distinct)
    for (let i = 0; i < 5; i += 1) {
      const res = await POST(makeConfirmRequest({ token: `invented-token-${i}-aaaaaaaa` }))
      expect(res.status).toBe(400)
    }

    // Genuine reset token is NOT locked out (200 OK instead of 429)
    const genuineRes = await POST(makeConfirmRequest({ token: 'genuine-reset-token-1234567890' }))
    expect(genuineRes.status).toBe(200)
    expect(await genuineRes.json()).toEqual({ ok: true, redirect: '/login?tenant=tenant-1' })

    // Repeated attempts against the SAME token still hit 429 on attempt #6
    const targetToken = 'repeated-invented-token-999999'
    for (let i = 0; i < 5; i += 1) {
      expect((await POST(makeConfirmRequest({ token: targetToken }))).status).toBe(400)
    }
    mockConfirmPasswordReset.mockClear()
    const sixthSameToken = await POST(makeConfirmRequest({ token: targetToken }))
    expect(sixthSameToken.status).toBe(429)
    expect(sixthSameToken.headers.get('X-RateLimit-Limit')).toBe('5')
    expect(mockConfirmPasswordReset).not.toHaveBeenCalled()
  })

  test('at trustProxyDepth=0, empty-token floods hit 429 without blocking a genuine reset token', async () => {
    mockRateLimiterService = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'reset-confirm-empty-test',
      trustProxyDepth: 0,
    })
    mockConfirmPasswordReset.mockResolvedValue({
      id: 'user-1',
      email: 'staff@example.com',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    for (let i = 0; i < 5; i += 1) {
      expect((await POST(makeConfirmRequest({ token: '' }))).status).toBe(400)
    }
    expect((await POST(makeConfirmRequest({ token: '' }))).status).toBe(429)

    const genuineRes = await POST(makeConfirmRequest({ token: 'genuine-reset-token-after-empty' }))
    expect(genuineRes.status).toBe(200)
  })

  test('at trustProxyDepth=1, trusted-IP limit still blocks attempt #6 from the same IP across distinct tokens', async () => {
    mockRateLimiterService = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'reset-confirm-depth1-test',
      trustProxyDepth: 1,
    })
    mockConfirmPasswordReset.mockResolvedValue(null)

    const makeIpRequest = (token: string, ip: string) => {
      const body = new URLSearchParams({ token, password: 'Str0ng-Passw0rd!' })
      return new Request('https://app.example.com/api/auth/reset/confirm', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': ip,
        },
        body: body.toString(),
      })
    }

    for (let i = 0; i < 5; i += 1) {
      expect((await POST(makeIpRequest(`distinct-token-${i}-aaaaaaaa`, '198.51.100.10'))).status).toBe(400)
    }
    const sixth = await POST(makeIpRequest('distinct-token-5-aaaaaaaa', '198.51.100.10'))
    expect(sixth.status).toBe(429)
    expect(sixth.headers.get('X-RateLimit-Limit')).toBe('5')

    // Another trusted IP is unaffected
    expect((await POST(makeIpRequest('distinct-token-6-aaaaaaaa', '203.0.113.20'))).status).toBe(400)
  })

  test('returns 413 on oversized payload and handles malformed Content-Type without throwing 500', async () => {
    mockRateLimiterService = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'reset-confirm-bounds-test',
      trustProxyDepth: 0,
    })

    const huge = new Request('https://app.example.com/api/auth/reset/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${'a'.repeat(17 * 1024)}&password=Str0ng-Passw0rd!`,
    })
    const tooLargeResponse = await POST(huge)
    expect(tooLargeResponse.status).toBe(413)
    expect(await tooLargeResponse.json()).toEqual({ ok: false, error: 'Wystąpił błąd. Spróbuj ponownie.' })
    expect(mockTranslate).toHaveBeenCalledWith('auth.login.errors.generic')

    const malformed = new Request('https://app.example.com/api/auth/reset/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'abc', password: 'Str0ng-Passw0rd!' }),
    })
    expect((await POST(malformed)).status).toBe(400)

    // Multipart FormData (browser fetch(url, { body: new FormData() })) parses cleanly
    mockConfirmPasswordReset.mockResolvedValueOnce({
      id: 'user-1',
      email: 'staff@example.com',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    const formData = new FormData()
    formData.set('token', 'multipart-reset-token-123456')
    formData.set('password', 'Str0ng-Passw0rd!')
    const multipartReq = new Request('https://app.example.com/api/auth/reset/confirm', {
      method: 'POST',
      body: formData,
    })
    expect((await POST(multipartReq)).status).toBe(200)
  })
})
