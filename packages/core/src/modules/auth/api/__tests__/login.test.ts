/** @jest-environment node */
import * as nativeArgon2 from '@node-rs/argon2'
import { randomUUID } from 'crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { RATE_LIMIT_FALLBACK_KEY, setRateLimiterResolver } from '@open-mercato/shared/lib/ratelimit/helpers'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { POST } from '@open-mercato/core/modules/auth/api/login'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'
import { signJwt } from '@open-mercato/shared/lib/auth/jwt'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { AuthSessionRejectedError } from '@open-mercato/core/modules/auth/lib/sessionEligibility'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { MAX_UNHINTED_STAFF_PASSWORD_CHECKS } from '@open-mercato/core/modules/auth/lib/multiTenantEmail'
import { compare as bcryptCompare, hash as bcryptHash } from 'bcryptjs'
import {
  PasswordHasherBusyError,
  createPasswordHasher,
  setPasswordHasher,
} from '@open-mercato/shared/lib/auth/passwordHasher'

jest.mock('bcryptjs', () => {
  const actual = jest.requireActual('bcryptjs')
  return { ...actual, compare: jest.fn((...args: [string, string]) => actual.compare(...args)) }
})
import {
  checkAuthRateLimit,
  resetAuthRateLimit,
} from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import {
  AUTH_RATE_LIMIT_CLIENT_COOKIE,
  createAuthRateLimitClientToken,
} from '@open-mercato/core/modules/auth/lib/rateLimitClientCookie'
import {
  AUTH_DEVICE_COOKIE,
  createAuthDeviceToken,
} from '@open-mercato/core/modules/auth/lib/deviceCookie'
import { NextResponse } from 'next/server'

const tenantId = randomUUID()
const orgId = randomUUID()
const mockTenantLookup = jest.fn(async () => ({ id: tenantId }))
const mockTenantBulkLookup = jest.fn(
  async (_em: unknown, _entity: unknown, where?: { id?: { $in?: string[] } }) => (
    (where?.id?.$in ?? []).map((id) => ({ id }))
  ),
)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockTenantLookup(...args as []),
  findWithDecryption: (...args: unknown[]) => mockTenantBulkLookup(...args as [unknown, unknown, { id?: { $in?: string[] } }?]),
}))

const authServiceMock = {
  findUsersByEmail: jest.fn(async (email: string) => ([{ id: 1, email, passwordHash: 'hash', tenantId, organizationId: orgId }])),
  findUserByEmailAndTenant: jest.fn(async (email: string) => ({ id: 1, email, passwordHash: 'hash', tenantId, organizationId: orgId })),
  verifyPassword: jest.fn(async () => true),
  getUserRoles: jest.fn(async () => ['admin']),
  updateLastLoginAt: jest.fn(async () => undefined),
  rehashPasswordIfNeeded: jest.fn(async () => false),
  createSession: jest.fn(async () => ({ session: { id: 'session-1' }, token: 'session-token' })),
  deleteSessionById: jest.fn(async () => undefined),
}

const containerMock = {
  resolve: jest.fn((name: string) => {
    if (name === 'authService') return authServiceMock
    if (name === 'eventBus') return { emitEvent: jest.fn(async () => undefined) }
    if (name === 'em') return {}
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? '',
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => containerMock,
}))

jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({ signJwt: jest.fn(() => 'jwt-token') }))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
  resetAuthRateLimit: jest.fn(async () => undefined),
}))

let mockSharedService: RateLimiterService | null = null

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: () => mockSharedService,
}))
setRateLimiterResolver(() => mockSharedService)

const mockReportError = jest.fn()

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
  reportTelemetryError: jest.fn(),
}))

function makeFormData(data: Record<string, string>) {
  const formData = new FormData()
  for (const [key, value] of Object.entries(data)) formData.append(key, value)
  return formData
}

describe('POST /api/auth/login with custom route interceptors', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, OM_AUTH_SIGN_IN_DURABLE_EVENTS: 'true' })
    registerApiInterceptors([])
    jest.clearAllMocks()
    mockTenantLookup.mockResolvedValue({ id: tenantId })
    jest.mocked(checkAuthRateLimit).mockImplementation(async ({ compoundConfig }) => ({
      error: null,
      compoundKey: compoundConfig ? 'login-key' : null,
    }))
  })

  afterEach(() => jest.restoreAllMocks())

  test.each([undefined, 'false'])('preserves legacy login events with durable enrichment set to %s', async (setting) => {
    if (setting === undefined) delete process.env.OM_AUTH_SIGN_IN_DURABLE_EVENTS
    else process.env.OM_AUTH_SIGN_IN_DURABLE_EVENTS = setting
    const { emitAuthEvent } = await import('@open-mercato/core/modules/auth/events')
    const login = () => POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'user-agent': 'Example browser' },
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))

    expect((await login()).status).toBe(200)
    authServiceMock.verifyPassword.mockResolvedValueOnce(false)
    expect((await login()).status).toBe(401)
    expect(jest.mocked(emitAuthEvent).mock.calls).toEqual([
      ['auth.login.success', { id: expect.any(String), email: 'user@example.com', tenantId, organizationId: orgId }, { tenantId, organizationId: orgId }],
      ['auth.login.failed', { email: 'user@example.com', reason: 'invalid_password' }],
    ])
  })

  test.each(['inactive', 'soft-deleted', 'missing'])('rejects a correct password for an %s tenant with the generic 401', async () => {
    mockTenantLookup.mockResolvedValueOnce(null as never)
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(authServiceMock.verifyPassword).toHaveBeenCalledWith(expect.anything(), 'secret')
    expect(authServiceMock.updateLastLoginAt).not.toHaveBeenCalled()
    expect(authServiceMock.rehashPasswordIfNeeded).not.toHaveBeenCalled()
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  test('records successful password bookkeeping after session eligibility succeeds', async () => {
    authServiceMock.createSession.mockImplementationOnce(async () => {
      expect(authServiceMock.updateLastLoginAt).not.toHaveBeenCalled()
      expect(authServiceMock.rehashPasswordIfNeeded).not.toHaveBeenCalled()
      expect(resetAuthRateLimit).not.toHaveBeenCalled()
      return { session: { id: 'session-1' }, token: 'session-token' }
    })
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(response.status).toBe(200)
    expect(authServiceMock.updateLastLoginAt).toHaveBeenCalledTimes(1)
    expect(authServiceMock.rehashPasswordIfNeeded).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'user@example.com' }),
      'secret',
    )
    expect(resetAuthRateLimit).toHaveBeenCalledWith('login-key', expect.objectContaining({ keyPrefix: 'login' }))
  })

  test('uses the verified sign-in address when the stored email is unreadable', async () => {
    const email = 'user@example.com'
    const sealed = encryptWithAesGcm(email, Buffer.alloc(32, 7).toString('base64')).raw
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([
      { id: 1, email: sealed, passwordHash: 'hash', tenantId, organizationId: orgId },
    ])

    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email, password: 'secret' }),
    }))

    expect(response.status).toBe(200)
    expect(signJwt).toHaveBeenCalledWith(expect.objectContaining({ email }))
    expect(authServiceMock.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ email: sealed }),
      expect.any(Date),
      expect.objectContaining({ email: sealed }),
    )
  })

  test('does not rehash when the password is wrong', async () => {
    authServiceMock.verifyPassword.mockResolvedValueOnce(false as never)
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'wrongpass' }),
    }))
    expect(response.status).toBe(401)
    expect(authServiceMock.rehashPasswordIfNeeded).not.toHaveBeenCalled()
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.failed',
      expect.objectContaining({
        email: 'user@example.com',
        reason: 'invalid_password',
      }),
      expect.objectContaining({ persistent: true, skipPersistentSubscribersInline: true }),
    )
  })

  test('audits final session denial without recording successful login bookkeeping', async () => {
    authServiceMock.createSession.mockRejectedValueOnce(new AuthSessionRejectedError())
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(authServiceMock.updateLastLoginAt).not.toHaveBeenCalled()
    expect(authServiceMock.rehashPasswordIfNeeded).not.toHaveBeenCalled()
    expect(resetAuthRateLimit).not.toHaveBeenCalled()
    expect(emitAuthEvent).toHaveBeenCalledTimes(1)
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.failed',
      expect.objectContaining({
        email: 'user@example.com',
        reason: 'account_deactivated',
      }),
      expect.objectContaining({ persistent: true, skipPersistentSubscribersInline: true }),
    )
  })

  test('revokes the provisional session if recording the login timestamp fails', async () => {
    authServiceMock.updateLastLoginAt.mockRejectedValueOnce(new Error('[internal] Timestamp write failed'))
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ ok: false, error: 'An error occurred. Please try again.' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(authServiceMock.deleteSessionById).toHaveBeenCalledWith('session-1')
    expect(resetAuthRateLimit).not.toHaveBeenCalled()
    expect(emitAuthEvent).not.toHaveBeenCalled()
  })

  test.each([
    'application/x-www-form-urlencoded',
    'multipart/form-data; boundary=login-form',
  ])('rejects an over-limit declared %s form before authentication', async (contentType) => {
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': contentType, 'content-length': String(16 * 1024 + 1) },
      body: '',
    }))

    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ ok: false, error: expect.any(String) })
    expect(containerMock.resolve).not.toHaveBeenCalled()
    expect(authServiceMock.verifyPassword).not.toHaveBeenCalled()
  })

  test.each([
    ['application/x-www-form-urlencoded', null],
    ['application/x-www-form-urlencoded', 'invalid'],
    ['application/x-www-form-urlencoded', '1'],
    ['multipart/form-data; boundary=login-form', null],
    ['multipart/form-data; boundary=login-form', 'invalid'],
    ['multipart/form-data; boundary=login-form', '1'],
  ])('bounds streamed %s with Content-Length %s before authentication', async (contentType, contentLength) => {
    const cancel = jest.fn()
    let consumedChunks = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        consumedChunks += 1
        if (consumedChunks > 20) controller.close()
        else controller.enqueue(new Uint8Array(4096))
      },
      cancel,
    }, { highWaterMark: 0 })
    const headers = new Headers({ 'content-type': contentType })
    if (contentLength !== null) headers.set('content-length', contentLength)

    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST', headers, body, duplex: 'half',
    } as RequestInit & { duplex: 'half' }))

    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ ok: false, error: 'An error occurred. Please try again.' })
    expect(consumedChunks).toBe(5)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(containerMock.resolve).not.toHaveBeenCalled()
    expect(authServiceMock.findUsersByEmail).not.toHaveBeenCalled()
    expect(authServiceMock.verifyPassword).not.toHaveBeenCalled()
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  test.each([
    ['application/x-www-form-urlencoded', 16383],
    ['application/x-www-form-urlencoded', 16384],
    ['multipart/form-data; boundary=login-form', 16383],
    ['multipart/form-data; boundary=login-form', 16384],
  ])('authenticates a valid %s form of exactly %i bytes', async (contentType, size) => {
    const multipart = contentType.startsWith('multipart/')
    const prefix = multipart
      ? '--login-form\r\nContent-Disposition: form-data; name="email"\r\n\r\nuser@example.com\r\n--login-form\r\nContent-Disposition: form-data; name="password"\r\n\r\nsecret\r\n--login-form\r\nContent-Disposition: form-data; name="padding"\r\n\r\n'
      : 'email=user%40example.com&password=secret&padding='
    const suffix = multipart ? '\r\n--login-form--\r\n' : ''
    const body = prefix + 'x'.repeat(size - prefix.length - suffix.length) + suffix
    expect(new TextEncoder().encode(body)).toHaveLength(size)

    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST', headers: { 'content-type': contentType }, body,
    }))

    expect(response.status).toBe(200)
    expect(authServiceMock.verifyPassword).toHaveBeenCalledWith(expect.anything(), 'secret')
    expect(authServiceMock.createSession).toHaveBeenCalledTimes(1)
  })

  test('accepts application/x-www-form-urlencoded login payloads', async () => {
    const form = new URLSearchParams()
    form.set('email', 'user@example.com')
    form.set('password', 'secret')
    form.set('remember', '1')

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body).toEqual({
      ok: true,
      token: 'jwt-token',
      redirect: '/backend',
      refreshToken: 'session-token',
    })
  })

  test('rejects a correct password for a deactivated user with the generic 401', async () => {
    const deactivated = { id: 1, email: 'user@example.com', passwordHash: 'hash', tenantId, organizationId: orgId, isConfirmed: false }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([deactivated])
    authServiceMock.verifyPassword.mockResolvedValueOnce(true)

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    })

    const res = await POST(req)
    expect(res.status).toBe(401)
    // Must be indistinguishable from a wrong password so the response never reveals
    // that the account exists but is deactivated.
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
    expect(authServiceMock.updateLastLoginAt).not.toHaveBeenCalled()
    expect(authServiceMock.rehashPasswordIfNeeded).not.toHaveBeenCalled()
    expect(resetAuthRateLimit).not.toHaveBeenCalled()
    expect(emitAuthEvent).toHaveBeenCalledTimes(1)

    // The audit stream is a different audience than the caller: it MUST be able to tell
    // a disabled account apart from a mistyped password.
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.failed',
      expect.objectContaining({ reason: 'account_deactivated', attemptId: expect.any(String), tenantId }),
      expect.objectContaining({ persistent: true, skipPersistentSubscribersInline: true, tenantId }),
    )
  })

  test('emits the existing password failure with resolved scope', async () => {
    authServiceMock.verifyPassword.mockResolvedValueOnce(false)
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'wrong-password' }),
    }))
    expect(response.status).toBe(401)
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.failed',
      expect.objectContaining({ reason: 'invalid_password', userId: '1', tenantId, organizationId: orgId }),
      { persistent: true, skipPersistentSubscribersInline: true, tenantId, organizationId: orgId },
    )
  })

  test('does not take trusted event scope from an unknown account request', async () => {
    authServiceMock.findUserByEmailAndTenant.mockResolvedValueOnce(null as never)
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'unknown@example.com', password: 'wrong-password', tenantId }),
    }))
    expect(response.status).toBe(401)
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.failed',
      expect.objectContaining({ reason: 'invalid_credentials', userId: null, tenantId: null }),
      { persistent: true, skipPersistentSubscribersInline: true, tenantId: null, organizationId: null },
    )
  })

  test('records a required-role denial without issuing a session', async () => {
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret', requireRole: 'other' }),
    }))
    expect(response.status).toBe(403)
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.failed',
      expect.objectContaining({ reason: 'role_denied', userId: '1', tenantId }),
      expect.objectContaining({ tenantId, persistent: true }),
    )
  })

  test('preserves the successful response when event enqueue fails and reports a safe error', async () => {
    jest.mocked(emitAuthEvent).mockRejectedValueOnce(new Error('sensitive job payload'))
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(response.status).toBe(200)
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.success',
      expect.objectContaining({ attemptId: 'session-1', occurredAt: expect.any(String) }),
      { persistent: true, skipPersistentSubscribersInline: true, tenantId, organizationId: orgId },
    )
    expect(mockReportError).toHaveBeenCalledWith(
      new Error('Failed to enqueue login event'),
      { module: 'auth', code: 'auth.login_event_enqueue_failed' },
    )
  })

  test('returns 400 for malformed multipart login bodies instead of throwing', async () => {
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data',
      },
      body: 'email=user@example.com&password=secret',
    })

    const res = await POST(req)
    expect(res.status).toBe(400)
    expect(authServiceMock.findUsersByEmail).not.toHaveBeenCalled()

    const body = await res.json()
    expect(body).toEqual({
      ok: false,
      error: 'Invalid credentials',
    })
  })

  test('rejects an oversized login body before parsing form fields or looking up a user', async () => {
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: new URLSearchParams({ email: 'user@example.com', password: 'x'.repeat(17 * 1024) }),
    })

    expect((await POST(req)).status).toBe(413)
    expect(authServiceMock.findUsersByEmail).not.toHaveBeenCalled()
    expect(checkAuthRateLimit).toHaveBeenCalledTimes(1)
  })

  test('checks a trusted client address before consuming the login body', async () => {
    jest.mocked(checkAuthRateLimit).mockResolvedValueOnce({
      error: NextResponse.json({ error: 'Too many requests' }, { status: 429 }),
      compoundKey: null,
    })
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: new URLSearchParams({ email: 'user@example.com', password: 'secret' }),
    })

    expect((await POST(req)).status).toBe(429)
    expect(req.bodyUsed).toBe(false)
    expect(checkAuthRateLimit).toHaveBeenCalledWith(expect.objectContaining({ ipCheck: 'trusted-only' }))
  })

  test.each([undefined, 'false', 'true'])('uses the staff-only limiter policy when configured as %s', async (setting) => {
    const original = process.env.RATE_LIMIT_LOGIN_REQUIRE_SHARED
    try {
      if (setting === undefined) delete process.env.RATE_LIMIT_LOGIN_REQUIRE_SHARED
      else process.env.RATE_LIMIT_LOGIN_REQUIRE_SHARED = setting
      const outage = NextResponse.json({ error: 'Service temporarily unavailable' }, { status: 503 })
      jest.mocked(checkAuthRateLimit).mockResolvedValueOnce({ error: null, compoundKey: null })
      jest.mocked(checkAuthRateLimit).mockResolvedValueOnce({ error: outage, compoundKey: null })
      const req = new Request('http://localhost/api/auth/login', {
        method: 'POST',
        body: makeFormData({ email: 'user@example.com', password: 'secret' }),
      })

      expect(await POST(req)).toBe(outage)
      expect(checkAuthRateLimit).toHaveBeenNthCalledWith(1, expect.objectContaining({
        ipCheck: 'trusted-only',
        requireShared: setting === 'true',
      }))
      expect(checkAuthRateLimit).toHaveBeenNthCalledWith(2, expect.objectContaining({
        ipCheck: 'untrusted-only',
        requireShared: setting === 'true',
      }))
      expect(authServiceMock.findUsersByEmail).not.toHaveBeenCalled()
    } finally {
      if (original === undefined) delete process.env.RATE_LIMIT_LOGIN_REQUIRE_SHARED
      else process.env.RATE_LIMIT_LOGIN_REQUIRE_SHARED = original
    }
  })

  test('returns unchanged login response when no interceptor matches', async () => {
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret', remember: '1' }),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body).toEqual({
      ok: true,
      token: 'jwt-token',
      redirect: '/backend',
      refreshToken: 'session-token',
    })

    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('auth_token=jwt-token')
    expect(setCookie).toContain('session_token=session-token')
    const { emitAuthEvent } = await import('@open-mercato/core/modules/auth/events')
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.success',
      expect.objectContaining({ id: '1', email: 'user@example.com', tenantId, organizationId: orgId }),
      { tenantId, organizationId: orgId, persistent: true, skipPersistentSubscribersInline: true },
    )
  })

  test('rejects raw // bypass in the redirect parameter (issue #1560)', async () => {
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({
        email: 'user@example.com',
        password: 'secret',
        redirect: '/backend//evil.com',
      }),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body.redirect).toBe('/backend')
  })

  test('rejects URL-encoded // bypass once the body parser decodes the value (issue #1560)', async () => {
    // Raw body uses %2F%2Fevil.com → URLSearchParams decodes to //evil.com before sanitization.
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=user%40example.com&password=secret&redirect=%2F%2Fevil.com',
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body.redirect).toBe('/backend')
  })

  test('rotates the browser session cookie even when remember me is disabled', async () => {
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body).toEqual({
      ok: true,
      token: 'jwt-token',
      redirect: '/backend',
    })

    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('auth_token=jwt-token')
    expect(setCookie).toContain('session_token=session-token')
    expect(authServiceMock.createSession).toHaveBeenCalledTimes(1)
  })

  test('applies body merge from matched after interceptor', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.merge',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return { merge: { mfa_required: true } }
            },
          },
        ],
      },
    ])

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body).toEqual({
      ok: true,
      token: 'jwt-token',
      redirect: '/backend',
      mfa_required: true,
    })
  })

  test('applies body replace from matched after interceptor and keeps cookies valid', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.replace',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return {
                replace: {
                  ok: true,
                  mfa_required: true,
                  challenge_id: 'challenge-1',
                  token: 'pending-token',
                },
              }
            },
          },
        ],
      },
    ])

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret', remember: '1' }),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body).toEqual({
      ok: true,
      mfa_required: true,
      challenge_id: 'challenge-1',
      token: 'pending-token',
    })

    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('auth_token=pending-token')
    // The replaced token is provisional, so no refresh cookie is planted — and any earlier one is
    // actively cleared, otherwise /api/auth/session/refresh would trade it for a full staff token
    // and skip the outstanding second factor (#5212).
    expect(setCookie).toContain('session_token=;')
    expect(setCookie).toMatch(/session_token=;[^,]*Max-Age=0/i)
    expect(setCookie).not.toContain('session_token=session-token')
  })

  test('clears a previously planted session_token when an interceptor replaces the issued token without remember-me', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.replace',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return {
                replace: {
                  ok: true,
                  mfa_required: true,
                  challenge_id: 'challenge-1',
                  token: 'pending-token',
                },
              }
            },
          },
        ],
      },
    ])

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('auth_token=pending-token')
    expect(setCookie).toMatch(/session_token=;[^,]*Max-Age=0/i)
    expect(setCookie).not.toContain('session_token=session-token')
  })

  test('expires the super-admin scope-selection cookies on a successful login (GHSA-6729)', async () => {
    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    // The 30-day om_selected_* cookies outlive sessions and applySuperAdminScope
    // honors them without checking who made the selection, so a selection left by
    // a previous user must not survive the identity change.
    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toMatch(/om_selected_org=;[^,]*Max-Age=0/i)
    expect(setCookie).toMatch(/om_selected_tenant=;[^,]*Max-Age=0/i)
  })

  test('expires the super-admin scope-selection cookies when an interceptor replaces the issued token (GHSA-6729)', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.replace.scope-cookies',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return {
                replace: {
                  ok: true,
                  mfa_required: true,
                  challenge_id: 'challenge-1',
                  token: 'pending-token',
                },
              }
            },
          },
        ],
      },
    ])

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toMatch(/om_selected_org=;[^,]*Max-Age=0/i)
    expect(setCookie).toMatch(/om_selected_tenant=;[^,]*Max-Age=0/i)
  })

  test('leaves the super-admin scope-selection cookies untouched when the login fails (GHSA-6729)', async () => {
    mockTenantLookup.mockResolvedValueOnce(null as never)
    const res = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))

    expect(res.status).toBe(401)
    // A failed login changes no identity — the browser keeps its current selection.
    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).not.toContain('om_selected_org')
    expect(setCookie).not.toContain('om_selected_tenant')
  })

  test.each([
    ['remember me disabled', {}],
    ['remember me enabled', { remember: '1' }],
  ])('fails closed without an access or refresh token when the after-interceptor fails (%s)', async (_label, extra) => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.fail',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              throw new Error('MFA challenge store unavailable')
            },
          },
        ],
      },
    ])

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret', ...extra }),
    })

    const res = await POST(req)
    expect(res.status).toBe(500)

    const body = await res.json()
    expect(body).toEqual({
      ok: false,
      error: 'An error occurred. Please try again.',
    })
    expect(body.token).toBeUndefined()
    expect(body.refreshToken).toBeUndefined()
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(authServiceMock.deleteSessionById).toHaveBeenCalledWith('session-1')
    expect(jest.mocked(emitAuthEvent).mock.calls.map(([eventId]) => eventId)).not.toContain('auth.login.success')
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.failed',
      expect.objectContaining({ email: 'user@example.com', reason: 'after_interceptor_failed' }),
      expect.objectContaining({ persistent: true, skipPersistentSubscribersInline: true }),
    )
    expect(mockReportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'auth',
        code: 'auth.login_interceptor_failed',
        attributes: { statusCode: 500 },
      }),
    )
  })

  test('returns the generic denied response even if session revocation and telemetry reporting both throw', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.fail',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              throw new Error('MFA challenge store unavailable')
            },
          },
        ],
      },
    ])
    authServiceMock.deleteSessionById.mockRejectedValueOnce(new Error('session store unavailable'))
    mockReportError.mockImplementation(() => {
      throw new Error('telemetry offline')
    })

    try {
      const req = new Request('http://localhost/api/auth/login', {
        method: 'POST',
        body: makeFormData({ email: 'user@example.com', password: 'secret', remember: '1' }),
      })

      const res = await POST(req)
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({
        ok: false,
        error: 'An error occurred. Please try again.',
      })
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(authServiceMock.deleteSessionById).toHaveBeenCalledWith('session-1')
    } finally {
      mockReportError.mockReset()
    }
  })
})

describe('POST /api/auth/login — after-interceptor response headers', () => {
  beforeEach(() => {
    registerApiInterceptors([])
    jest.clearAllMocks()
    mockTenantLookup.mockResolvedValue({ id: tenantId })
  })

  test('carries a header returned by an after interceptor onto the response', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.header',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return { headers: { 'x-mfa-challenge': 'c-1' } }
            },
          },
        ],
      },
    ])

    const res = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))

    expect(res.status).toBe(200)
    expect(res.headers.get('x-mfa-challenge')).toBe('c-1')
  })

  test('carries a header accumulated before the throw onto the rejected response', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.header.before-throw',
            targetRoute: 'auth/login',
            methods: ['POST'],
            priority: 2,
            async after() {
              return { headers: { 'x-correlation-id': 'c-1' } }
            },
          },
          {
            id: 'example.auth.login.header.throws',
            targetRoute: 'auth/login',
            methods: ['POST'],
            priority: 1,
            async after() {
              throw new Error('boom')
            },
          },
        ],
      },
    ])

    const res = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))

    expect(res.status).toBe(500)
    expect(res.headers.get('x-correlation-id')).toBe('c-1')
  })

  test.each([
    ['valid', '1', 200],
    ['control character', 'a\u0001b', 500],
    ['DEL', 'a\u007fb', 500],
  ] as const)('serializes the login response over HTTP with a %s header', async (_label, value, status) => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.header.cookie-safe',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return { headers: { 'x-example': value } }
            },
          },
        ],
      },
    ])

    const res = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))

    const body = await res.text()
    const server = createServer((_request, response) => {
      response.statusCode = res.status
      response.setHeaders(res.headers)
      response.end(body)
    })
    server.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('[internal] Expected a TCP listener')
      const received = await fetch(`http://127.0.0.1:${address.port}/api/auth/login`, { method: 'POST' })
      const payload = await received.json()
      expect(received.status).toBe(status)
      const cookies = received.headers.getSetCookie()
      if (status === 500) {
        expect(payload).toMatchObject({ ok: false })
        expect(received.headers.has('x-example')).toBe(false)
        expect(cookies).toEqual([])
        expect(authServiceMock.deleteSessionById).toHaveBeenCalled()
      } else {
        expect(received.headers.get('x-example')).toBe(value)
        expect(cookies).toEqual(expect.arrayContaining([
          expect.stringMatching(/^auth_token=/),
          expect.stringMatching(/^session_token=/),
        ]))
      }
    } finally {
      server.close()
    }
  })
})

describe('account enumeration hardening (issue #2242)', () => {
  beforeEach(() => {
    registerApiInterceptors([])
    jest.clearAllMocks()
  })

  function loginRequest(extra: Record<string, string> = {}) {
    return new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret', ...extra }),
    })
  }

  test('an email registered in multiple tenants with colliding passwords returns a uniform 401, never a 400 tenant oracle', async () => {
    const userA = { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId }
    const userB = { id: 2, email: 'user@example.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: orgId }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([userA, userB])

    const res = await POST(loginRequest())
    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body).toEqual({ ok: false, error: 'Invalid email or password' })

    // Both active candidates are verified plus fixed padding slots so timing
    // cannot reveal account count; because both matched the same password,
    // sign-in stays ambiguous and returns the uniform 401.
    expect(authServiceMock.verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
    expect(authServiceMock.verifyPassword).toHaveBeenNthCalledWith(1, userA, 'secret')
    expect(authServiceMock.verifyPassword).toHaveBeenNthCalledWith(2, userB, 'secret')
    expect(authServiceMock.verifyPassword).toHaveBeenNthCalledWith(3, null, 'secret')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('unknown email, wrong password, and multi-tenant cases return byte-identical 401 bodies', async () => {
    // Unknown email
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([])
    const unknownRes = await POST(loginRequest())
    const unknownBody = await unknownRes.json()

    // Wrong password (single user, verification fails)
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([
      { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
    ])
    authServiceMock.verifyPassword.mockResolvedValueOnce(false)
    const wrongPasswordRes = await POST(loginRequest())
    const wrongPasswordBody = await wrongPasswordRes.json()

    // Multi-tenant wrong password
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([
      { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
      { id: 2, email: 'user@example.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: orgId },
    ])
    authServiceMock.verifyPassword.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    const multiTenantWrongRes = await POST(loginRequest())
    const multiTenantWrongBody = await multiTenantWrongRes.json()

    // Multi-tenant ambiguous same-password match
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([
      { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
      { id: 2, email: 'user@example.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: orgId },
    ])
    const multiTenantRes = await POST(loginRequest())
    const multiTenantBody = await multiTenantRes.json()

    expect(unknownRes.status).toBe(401)
    expect(wrongPasswordRes.status).toBe(401)
    expect(multiTenantWrongRes.status).toBe(401)
    expect(multiTenantRes.status).toBe(401)
    expect(unknownBody).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(wrongPasswordBody).toEqual(unknownBody)
    expect(multiTenantWrongBody).toEqual(unknownBody)
    expect(multiTenantBody).toEqual(unknownBody)
  })

  test('always runs the fixed unhinted password comparisons even for an unknown email (timing equalizer)', async () => {
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([])
    const res = await POST(loginRequest())
    expect(res.status).toBe(401)
    expect(authServiceMock.verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
    for (let i = 1; i <= MAX_UNHINTED_STAFF_PASSWORD_CHECKS; i += 1) {
      expect(authServiceMock.verifyPassword).toHaveBeenNthCalledWith(i, null, 'secret')
    }
  })

  test('signs in the matching account when two tenants share an email with distinct passwords (#14643)', async () => {
    const otherTenantId = randomUUID()
    const victim = { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId, isConfirmed: true }
    const other = { id: 2, email: 'user@example.com', passwordHash: 'h2', tenantId: otherTenantId, organizationId: randomUUID(), isConfirmed: true }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([victim, other])
    authServiceMock.verifyPassword.mockImplementationOnce(async () => true).mockImplementationOnce(async () => false)

    const res = await POST(loginRequest())

    expect(res.status).toBe(200)
    expect(authServiceMock.verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
    expect(authServiceMock.createSession).toHaveBeenCalledWith(
      victim,
      expect.any(Date),
      expect.objectContaining({ email: 'user@example.com', passwordHash: 'h1' }),
    )
    expect(signJwt).toHaveBeenCalledWith(expect.objectContaining({ sub: '1', tenantId }))
  })

  test('ignores a passwordless colliding account (open invitation or SCIM user) during unhinted sign-in (#14643)', async () => {
    const victim = { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId, isConfirmed: true }
    const invited = { id: 2, email: 'user@example.com', passwordHash: null, tenantId: randomUUID(), organizationId: randomUUID(), isConfirmed: true }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([victim, invited])
    authServiceMock.verifyPassword.mockImplementationOnce(async () => true)

    const res = await POST(loginRequest())

    expect(res.status).toBe(200)
    expect(authServiceMock.verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
    expect(authServiceMock.verifyPassword).not.toHaveBeenCalledWith(invited, expect.anything())
    expect(authServiceMock.createSession).toHaveBeenCalledWith(victim, expect.any(Date), expect.anything())
  })

  test('ignores a deactivated colliding account with a password (SCIM delete state) during unhinted sign-in (#14643)', async () => {
    const victim = { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId, isConfirmed: true }
    const deactivated = { id: 2, email: 'user@example.com', passwordHash: 'h1', tenantId: randomUUID(), organizationId: randomUUID(), isConfirmed: false }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([victim, deactivated])
    authServiceMock.verifyPassword.mockImplementationOnce(async () => true)

    const res = await POST(loginRequest())

    expect(res.status).toBe(200)
    expect(authServiceMock.verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
    expect(authServiceMock.verifyPassword).not.toHaveBeenCalledWith(deactivated, expect.anything())
    expect(authServiceMock.createSession).toHaveBeenCalledWith(victim, expect.any(Date), expect.anything())
  })

  test('signs in the active tenant when a second colliding account belongs to an inactive tenant (#14643)', async () => {
    const inactiveTenantId = randomUUID()
    const victim = { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId, isConfirmed: true }
    const stale = { id: 2, email: 'user@example.com', passwordHash: 'h1', tenantId: inactiveTenantId, organizationId: randomUUID(), isConfirmed: true }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([victim, stale])
    authServiceMock.verifyPassword.mockImplementation(async (candidate: unknown) => candidate !== null)
    mockTenantLookup.mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) => (
      where?.id === tenantId ? { id: tenantId } : null
    ) as never)
    mockTenantBulkLookup.mockImplementationOnce(async (_em: unknown, _entity: unknown, where?: { id?: { $in?: string[] } }) => (
      (where?.id?.$in ?? []).includes(tenantId) ? [{ id: tenantId }] : []
    ))

    try {
      const res = await POST(loginRequest())

      expect(res.status).toBe(200)
      expect(authServiceMock.createSession).toHaveBeenCalledWith(victim, expect.any(Date), expect.anything())
      expect(mockTenantBulkLookup).toHaveBeenCalledTimes(1)
    } finally {
      authServiceMock.verifyPassword.mockImplementation(async () => true)
      mockTenantLookup.mockResolvedValue({ id: tenantId })
    }
  })

  test('bulk-resolves tenant activity in one query when many inactive-tenant collisions precede an active account (#14643)', async () => {
    const inactiveUsers = Array.from({ length: 50 }, (_, idx) => ({
      id: `u-inactive-${idx}`,
      email: 'user@example.com',
      passwordHash: `h-inactive-${idx}`,
      tenantId: randomUUID(),
      organizationId: randomUUID(),
      isConfirmed: true,
      createdAt: new Date(Date.UTC(2024, 0, idx + 1)),
    }))
    const victim = {
      id: 'u-active-victim',
      email: 'user@example.com',
      passwordHash: 'h-victim',
      tenantId,
      organizationId: orgId,
      isConfirmed: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([...inactiveUsers, victim])
    authServiceMock.verifyPassword.mockImplementation(async (candidate: { id?: string } | null) => candidate?.id === victim.id)
    mockTenantBulkLookup.mockImplementationOnce(async (_em: unknown, _entity: unknown, where?: { id?: { $in?: string[] } }) => (
      (where?.id?.$in ?? []).includes(tenantId) ? [{ id: tenantId }] : []
    ))

    try {
      const res = await POST(loginRequest())

      expect(res.status).toBe(200)
      expect(mockTenantBulkLookup).toHaveBeenCalledTimes(1)
      expect(mockTenantLookup).not.toHaveBeenCalled()
      expect(authServiceMock.verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
      expect(authServiceMock.createSession).toHaveBeenCalledWith(victim, expect.any(Date), expect.anything())
    } finally {
      authServiceMock.verifyPassword.mockImplementation(async () => true)
    }
  })

  test('keeps the oldest account reachable and bounds verification count when colliding rows exceed the cap (#14643)', async () => {
    const victim = {
      id: 'u-victim',
      email: 'user@example.com',
      passwordHash: 'h-victim',
      tenantId,
      organizationId: orgId,
      isConfirmed: true,
      createdAt: new Date('2025-01-01T00:00:00.000Z'),
    }
    const extraUsers = Array.from({ length: MAX_UNHINTED_STAFF_PASSWORD_CHECKS + 2 }, (_, idx) => ({
      id: `u-attacker-${idx}`,
      email: 'user@example.com',
      passwordHash: `h-attacker-${idx}`,
      tenantId: randomUUID(),
      organizationId: randomUUID(),
      isConfirmed: true,
      createdAt: new Date(Date.UTC(2026, 5, idx + 1)),
    }))
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([...extraUsers, victim])
    authServiceMock.verifyPassword.mockImplementation(async (candidate: { id?: string } | null) => candidate?.id === victim.id)

    try {
      const res = await POST(loginRequest())

      expect(res.status).toBe(200)
      expect(authServiceMock.verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
      expect(authServiceMock.createSession).toHaveBeenCalledWith(victim, expect.any(Date), expect.anything())
    } finally {
      authServiceMock.verifyPassword.mockImplementation(async () => true)
    }
  })

  test('does not attribute failed unhinted login events to tenant A when a deactivated or invited colliding row exists in tenant B', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, OM_AUTH_SIGN_IN_DURABLE_EVENTS: 'true' })
    const userA = { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId, isConfirmed: true }
    const deactivatedB = { id: 2, email: 'user@example.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: randomUUID(), isConfirmed: false }
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([userA, deactivatedB])
    authServiceMock.verifyPassword.mockResolvedValueOnce(false)

    const res = await POST(loginRequest())

    expect(res.status).toBe(401)
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.failed',
      expect.objectContaining({
        email: 'user@example.com',
        userId: null,
        tenantId: null,
        organizationId: null,
        reason: 'invalid_credentials',
      }),
      expect.objectContaining({ tenantId: null, organizationId: null, persistent: true }),
    )
  })

  test('runs the same tenant eligibility query across unknown, multi-tenant, deactivated, inactive-tenant, tenantless, and wrong-password failures (#13969)', async () => {
    const sentinelTenantId = '00000000-0000-0000-0000-000000000000'
    const cases: Array<{
      name: string
      setup: () => void
      request: () => Request
      expectedVerifyCalls: number
      expectedTenantLookupMode: 'single' | 'bulk'
      expectedTenantLookupId?: string
    }> = [
      {
        name: 'existing user wrong password',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce(null as never)
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([
            { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
          ])
          authServiceMock.verifyPassword.mockResolvedValueOnce(false)
        },
        request: () => loginRequest(),
        expectedVerifyCalls: MAX_UNHINTED_STAFF_PASSWORD_CHECKS,
        expectedTenantLookupMode: 'single',
        expectedTenantLookupId: sentinelTenantId,
      },
      {
        name: 'unknown email without tenantId',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce(null as never)
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([])
        },
        request: () => loginRequest(),
        expectedVerifyCalls: MAX_UNHINTED_STAFF_PASSWORD_CHECKS,
        expectedTenantLookupMode: 'single',
        expectedTenantLookupId: sentinelTenantId,
      },
      {
        name: 'unknown email with tenantId',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce({ id: tenantId })
          authServiceMock.findUserByEmailAndTenant.mockResolvedValueOnce(null as never)
          authServiceMock.verifyPassword.mockResolvedValueOnce(false)
        },
        request: () => loginRequest({ tenantId }),
        expectedVerifyCalls: 1,
        expectedTenantLookupMode: 'single',
        expectedTenantLookupId: tenantId,
      },
      {
        name: 'multi-tenant ambiguous email (wrong password)',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce(null as never)
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([
            { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
            { id: 2, email: 'user@example.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: orgId },
          ])
          authServiceMock.verifyPassword.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
        },
        request: () => loginRequest(),
        expectedVerifyCalls: MAX_UNHINTED_STAFF_PASSWORD_CHECKS,
        expectedTenantLookupMode: 'single',
        expectedTenantLookupId: sentinelTenantId,
      },
      {
        name: 'multi-tenant ambiguous email (both match password)',
        setup: () => {
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([
            { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
            { id: 2, email: 'user@example.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: orgId },
          ])
        },
        request: () => loginRequest(),
        expectedVerifyCalls: MAX_UNHINTED_STAFF_PASSWORD_CHECKS,
        expectedTenantLookupMode: 'bulk',
      },
      {
        name: 'deactivated user',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce(null as never)
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([
            { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId, isConfirmed: false } as never,
          ])
        },
        request: () => loginRequest(),
        expectedVerifyCalls: MAX_UNHINTED_STAFF_PASSWORD_CHECKS,
        expectedTenantLookupMode: 'single',
        expectedTenantLookupId: sentinelTenantId,
      },
      {
        name: 'inactive tenant',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce(null as never)
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([
            { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
          ])
          authServiceMock.verifyPassword.mockResolvedValueOnce(true)
        },
        request: () => loginRequest(),
        expectedVerifyCalls: MAX_UNHINTED_STAFF_PASSWORD_CHECKS,
        expectedTenantLookupMode: 'single',
        expectedTenantLookupId: tenantId,
      },
      {
        name: 'tenantless user wrong password',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce(null as never)
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([
            { id: 1, email: 'root@example.com', passwordHash: 'h1', tenantId: null as never, organizationId: null as never },
          ])
          authServiceMock.verifyPassword.mockResolvedValueOnce(false)
        },
        request: () => loginRequest({ email: 'root@example.com' }),
        expectedVerifyCalls: MAX_UNHINTED_STAFF_PASSWORD_CHECKS,
        expectedTenantLookupMode: 'single',
        expectedTenantLookupId: sentinelTenantId,
      },
    ]

    for (const testCase of cases) {
      mockTenantLookup.mockClear()
      mockTenantBulkLookup.mockClear()
      authServiceMock.verifyPassword.mockClear()
      authServiceMock.createSession.mockClear()
      testCase.setup()

      const res = await POST(testCase.request())
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ ok: false, error: 'Invalid email or password' })
      expect(authServiceMock.verifyPassword).toHaveBeenCalledTimes(testCase.expectedVerifyCalls)
      expect(mockTenantLookup.mock.calls.length + mockTenantBulkLookup.mock.calls.length).toBe(1)
      if (testCase.expectedTenantLookupMode === 'single') {
        expect(mockTenantLookup).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          { id: testCase.expectedTenantLookupId, isActive: true, deletedAt: null },
          { fields: ['id'], refresh: true },
        )
      } else {
        expect(mockTenantBulkLookup).toHaveBeenCalledTimes(1)
      }
      expect(authServiceMock.createSession).not.toHaveBeenCalled()
    }
  })

  test('preserves tenantless staff login when the sentinel tenant lookup returns null (#13969)', async () => {
    mockTenantLookup.mockResolvedValueOnce(null as never)
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([
      { id: 1, email: 'root@example.com', passwordHash: 'h1', tenantId: null as never, organizationId: null as never },
    ])
    authServiceMock.verifyPassword.mockResolvedValueOnce(true)

    const res = await POST(loginRequest({ email: 'root@example.com' }))

    expect(res.status).toBe(200)
    expect(mockTenantLookup).toHaveBeenCalledTimes(1)
    expect(authServiceMock.createSession).toHaveBeenCalledTimes(1)
  })
})

describe.each(['padding', 'schedule-bcrypt', 'schedule-historical'])('POST /api/auth/login — password work profile across rejections (%s)', (scheduleMode) => {
  const realVerify = (user: unknown, password: string) =>
    new AuthService({} as never).verifyPassword(user as never, password)
  let storedHash = ''

  beforeAll(async () => {
    storedHash = await bcryptHash('secret', 4)
    if (scheduleMode === 'schedule-historical') storedHash = await nativeArgon2.hash('secret', { memoryCost: 1024, timeCost: 1, parallelism: 2, version: 0, salt: Buffer.alloc(8, 7), outputLen: 64 })
  })

  beforeEach(() => {
    registerApiInterceptors([])
    jest.clearAllMocks()
    mockTenantLookup.mockResolvedValue({ id: tenantId })
    authServiceMock.verifyPassword.mockImplementation(realVerify as never)
  })

  afterEach(() => {
    authServiceMock.verifyPassword.mockImplementation(async () => true)
    setPasswordHasher(null)
  })

  function installCountingHasher() {
    const argon2 = {
      hash: jest.fn(async (...args: Parameters<typeof nativeArgon2.hash>) => scheduleMode === 'padding' ? '$argon2id$v=19$m=1024,t=1,p=1$AQEBAQEBAQEBAQEBAQEBAQ$AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI' : nativeArgon2.hash(...args)),
      verify: jest.fn(async (...args: Parameters<typeof nativeArgon2.verify>) => scheduleMode === 'padding' ? false : nativeArgon2.verify(...args)),
    }
    setPasswordHasher(createPasswordHasher(
      { algorithm: 'argon2id', bcryptCost: 4, argon2id: { memoryCost: 1024, timeCost: 1, parallelism: 1 },
        ...(scheduleMode !== 'padding' ? { verificationSchedule: {
          profiles: [
            { algorithm: 'bcrypt' as const, cost: 4 },
            { algorithm: 'argon2id' as const, version: 19 as const, memoryCost: 1024, timeCost: 1, parallelism: 1, saltLength: 16, outputLength: 32 },
            { algorithm: 'argon2id' as const, version: 16 as const, memoryCost: 1024, timeCost: 1, parallelism: 2, saltLength: 8, outputLength: 64 },
          ],
          budgets: { maxProfileCount: 3, maxMemoryKiB: 1024, maxWorkKiBPasses: 8192, maxBcryptWork: 48,
            maxSaltLength: 16, maxOutputLength: 64, maxConcurrency: 1, maxQueue: 1, maxConcurrentMemoryKiB: 1024 },
        } } : {}),
      },
      { loadArgon2: async () => argon2, bcrypt: { hash: bcryptHash, compare: bcryptCompare } },
    ))
    return argon2
  }

  async function profileOf(setup: () => void, password: string) {
    const argon2 = installCountingHasher()
    jest.mocked(bcryptCompare).mockClear()
    setup()
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password }),
    }))
    return {
      status: response.status,
      work: {
        argon2Hash: argon2.hash.mock.calls.length,
        argon2Verify: argon2.verify.mock.calls.length,
        bcrypt: jest.mocked(bcryptCompare).mock.calls.length,
      },
    }
  }

  const activeUser = () => ({ id: 1, email: 'user@example.com', passwordHash: storedHash, tenantId, organizationId: orgId })

  test('a correct password on a deactivated, inactive-tenant, or multi-tenant account costs the same as a wrong password', async () => {
    const wrongPassword = await profileOf(() => {
      authServiceMock.findUsersByEmail.mockResolvedValueOnce([activeUser()])
    }, 'wrong-password')
    const unknownAccount = await profileOf(() => {
      authServiceMock.findUsersByEmail.mockResolvedValueOnce([])
    }, 'secret')
    const deactivated = await profileOf(() => {
      authServiceMock.findUsersByEmail.mockResolvedValueOnce([{ ...activeUser(), isConfirmed: false }])
    }, 'secret')
    const inactiveTenant = await profileOf(() => {
      authServiceMock.findUsersByEmail.mockResolvedValueOnce([activeUser()])
      mockTenantLookup.mockResolvedValueOnce(null as never)
    }, 'secret')
    const multiTenantWrongPassword = await profileOf(() => {
      authServiceMock.findUsersByEmail.mockResolvedValueOnce([
        activeUser(),
        { ...activeUser(), id: 2, tenantId: randomUUID() },
      ])
    }, 'wrong-password')
    const multiTenantSamePassword = await profileOf(() => {
      authServiceMock.findUsersByEmail.mockResolvedValueOnce([
        activeUser(),
        { ...activeUser(), id: 2, tenantId: randomUUID() },
      ])
    }, 'secret')
    const overCapAccounts = await profileOf(() => {
      authServiceMock.findUsersByEmail.mockResolvedValueOnce(
        Array.from({ length: MAX_UNHINTED_STAFF_PASSWORD_CHECKS + 2 }, (_, idx) => ({
          ...activeUser(),
          id: idx + 1,
          tenantId: randomUUID(),
        })),
      )
    }, 'wrong-password')

    const checksPerAttempt = MAX_UNHINTED_STAFF_PASSWORD_CHECKS
    expect(wrongPassword).toEqual({
      status: 401,
      work: {
        argon2Hash: scheduleMode === 'padding' ? 1 : 2,
        argon2Verify: (scheduleMode === 'padding' ? 1 : 2) * checksPerAttempt,
        bcrypt: checksPerAttempt,
      },
    })
    expect(unknownAccount).toEqual(wrongPassword)
    expect(deactivated).toEqual(wrongPassword)
    expect(inactiveTenant).toEqual(wrongPassword)
    expect(multiTenantWrongPassword).toEqual(wrongPassword)
    expect(multiTenantSamePassword).toEqual(wrongPassword)
    expect(overCapAccounts).toEqual(wrongPassword)
  })

  test('answers a full password-hashing queue with a generic 503 and Retry-After', async () => {
    authServiceMock.verifyPassword.mockRejectedValueOnce(new PasswordHasherBusyError() as never)
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('answers a saturated default bcrypt queue with 503 and Retry-After for both existing and unknown accounts', async () => {
    const releases: Array<() => void> = []
    let saturated = true
    setPasswordHasher(createPasswordHasher(
      {
        algorithm: 'bcrypt',
        bcryptCost: 4,
        argon2id: { memoryCost: 1024, timeCost: 1, parallelism: 1 },
        argon2Limits: { maxConcurrency: 1, maxQueue: 0 },
      },
      {
        bcrypt: {
          hash: async () => storedHash,
          compare: () => new Promise<boolean>((resolve) => {
            if (saturated) releases.push(() => resolve(false))
            else resolve(false)
          }),
        },
      },
    ))
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([activeUser()])
    const active = POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'active@example.com', password: 'secret' }),
    }))
    for (let attempt = 0; attempt < 20 && releases.length === 0; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(releases).toHaveLength(1)

    authServiceMock.findUsersByEmail.mockResolvedValueOnce([activeUser()])
    const overflowExisting = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'existing@example.com', password: 'secret' }),
    }))
    expect(overflowExisting.status).toBe(503)
    expect(overflowExisting.headers.get('retry-after')).toBe('1')

    authServiceMock.findUsersByEmail.mockResolvedValueOnce([])
    const overflowUnknown = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'missing@example.com', password: 'secret' }),
    }))
    expect(overflowUnknown.status).toBe(503)
    expect(overflowUnknown.headers.get('retry-after')).toBe('1')
    expect(authServiceMock.createSession).not.toHaveBeenCalled()

    saturated = false
    releases.splice(0).forEach((release) => release())
    expect((await active).status).toBe(401)
  })
})

const redisUrl = process.env.QUEUE_TEST_REDIS_URL
const describeWithRedis = redisUrl ? describe : describe.skip

describeWithRedis('POST /api/auth/login with a real shared Redis limiter', () => {
  const compoundConfig = readEndpointRateLimitConfig('LOGIN', {
    points: 5, duration: 60, blockDuration: 60, keyPrefix: 'login',
  })
  const ipConfig = readEndpointRateLimitConfig('LOGIN_IP', {
    points: 20, duration: 60, blockDuration: 60, keyPrefix: 'login-ip',
  })
  const readinessConfig = { points: 100, duration: 10, keyPrefix: 'ready', requireShared: true }
  const proxyIp = '192.0.2.40'
  let originalEnv: NodeJS.ProcessEnv
  let email: string
  let namespace: string
  let disconnected = false

  async function connectSharedLimiter() {
    const service = new RateLimiterService({
      enabled: true, strategy: 'redis', redisUrl, keyPrefix: namespace, trustProxyDepth: 1,
    })
    mockSharedService = service
    await service.initialize()
    disconnected = false
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const result = await service.consume('probe', readinessConfig)
      if (!result.degraded && result.allowed) return
      await delay(50)
    }
    throw new Error('[internal] Redis rate limiter did not become ready')
  }

  function signIn(password = 'secret', trustedAddress = false) {
    return POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: trustedAddress ? { 'x-forwarded-for': proxyIp } : {},
      body: makeFormData({ email, password }),
    }))
  }

  beforeEach(async () => {
    originalEnv = process.env
    process.env = {
      ...originalEnv,
      OM_INTEGRATION_TEST: 'false',
      OM_TEST_AUTH_RATE_LIMIT_MODE: '',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_LOGIN_REQUIRE_SHARED: 'true',
    }
    namespace = `staff-login-test:${randomUUID()}`
    email = `staff-${randomUUID()}@example.test`
    jest.clearAllMocks()
    registerApiInterceptors([])
    mockTenantLookup.mockResolvedValue({ id: tenantId })
    const actual = jest.requireActual<typeof import('@open-mercato/core/modules/auth/lib/rateLimitCheck')>(
      '@open-mercato/core/modules/auth/lib/rateLimitCheck',
    )
    jest.mocked(checkAuthRateLimit).mockImplementation(actual.checkAuthRateLimit)
    jest.mocked(resetAuthRateLimit).mockImplementation(actual.resetAuthRateLimit)
    await connectSharedLimiter()
  })

  afterEach(async () => {
    try {
      if (mockSharedService) {
        if (disconnected) await connectSharedLimiter()
        const accountHash = computeEmailHash(email)
        await Promise.all([
          mockSharedService.delete('probe', readinessConfig),
          mockSharedService.delete(proxyIp, { ...ipConfig, requireShared: true }),
          mockSharedService.delete(RATE_LIMIT_FALLBACK_KEY, { ...ipConfig, requireShared: true }),
          mockSharedService.delete(`${proxyIp}:${accountHash}`, { ...compoundConfig, requireShared: true }),
          mockSharedService.delete(`${RATE_LIMIT_FALLBACK_KEY}:${accountHash}`, { ...compoundConfig, requireShared: true }),
          mockSharedService.delete('1', {
            ...readEndpointRateLimitConfig('LOGIN_ACCOUNT', { points: 15, duration: 300, keyPrefix: 'login-account' }),
            requireShared: true,
          }),
        ])
      }
    } finally {
      await mockSharedService?.destroy()
      mockSharedService = null
      process.env = originalEnv
    }
  })

  it('resets the shared account counter after a successful sign-in with a trusted address', async () => {
    const config = { ...compoundConfig, requireShared: true }
    const key = `${proxyIp}:${computeEmailHash(email)}`
    await mockSharedService?.consume(key, config)
    expect(await mockSharedService?.get(key, config)).toMatchObject({ consumedPoints: 1 })
    expect((await signIn('secret', true)).status).toBe(200)
    expect(await mockSharedService?.get(key, config)).toBeNull()
  })

  it('enforces the fallback rate limit through Redis before creating a session', async () => {
    const config = { ...compoundConfig, requireShared: true }
    const key = `${RATE_LIMIT_FALLBACK_KEY}:${computeEmailHash(email)}`
    for (let point = 0; point < config.points; point += 1) {
      await mockSharedService?.consume(key, config)
    }
    const response = await signIn()
    expect(response.status).toBe(429)
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  it('returns a generic 503 without a session during a disconnected shared store and recovers after reconnecting', async () => {
    await mockSharedService?.destroy()
    disconnected = true
    const trusted = await signIn('secret', true)
    const fallback = await signIn('incorrect')
    expect(trusted.status).toBe(503)
    expect(fallback.status).toBe(503)
    expect(await trusted.json()).toEqual(await fallback.json())
    expect(authServiceMock.createSession).not.toHaveBeenCalled()

    process.env.RATE_LIMIT_LOGIN_REQUIRE_SHARED = 'false'
    expect((await signIn()).status).toBe(200)
    process.env.RATE_LIMIT_LOGIN_REQUIRE_SHARED = 'true'
    process.env.RATE_LIMIT_ENABLED = 'false'
    expect((await signIn()).status).toBe(200)
    process.env.RATE_LIMIT_ENABLED = 'true'

    await connectSharedLimiter()
    expect((await signIn()).status).toBe(200)
  })
})

describe('POST /api/auth/login — direct-mode lockout protection (issue #10695)', () => {
  let originalEnv: NodeJS.ProcessEnv
  let email: string

  function installRealRateLimiter(trustProxyDepth: number) {
    mockSharedService = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: `rl-${randomUUID()}`,
      trustProxyDepth,
    })
  }

  function submitLogin(password: string, headers: Record<string, string> = {}) {
    return POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers,
      body: makeFormData({ email, password }),
    }))
  }

  beforeEach(() => {
    originalEnv = process.env
    process.env = {
      ...originalEnv,
      OM_INTEGRATION_TEST: 'false',
      OM_TEST_AUTH_RATE_LIMIT_MODE: '',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_LOGIN_REQUIRE_SHARED: 'false',
    }
    email = `user-${randomUUID()}@example.test`
    jest.clearAllMocks()
    registerApiInterceptors([])
    mockTenantLookup.mockResolvedValue({ id: tenantId })
    authServiceMock.verifyPassword.mockImplementation(async (_user: unknown, password: string) => password === 'correct-password')
    const actual = jest.requireActual<typeof import('@open-mercato/core/modules/auth/lib/rateLimitCheck')>(
      '@open-mercato/core/modules/auth/lib/rateLimitCheck',
    )
    jest.mocked(checkAuthRateLimit).mockImplementation(actual.checkAuthRateLimit)
    jest.mocked(resetAuthRateLimit).mockImplementation(actual.resetAuthRateLimit)
  })

  afterEach(async () => {
    await mockSharedService?.destroy()
    mockSharedService = null
    process.env = originalEnv
    authServiceMock.verifyPassword.mockImplementation(async () => true)
  })

  function extractRateLimitCookie(res: Response): string | null {
    const setCookie = res.headers.get('set-cookie') ?? ''
    const match = setCookie.match(new RegExp(`${AUTH_RATE_LIMIT_CLIENT_COOKIE}=([^;,]+)`))
    return match ? `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${match[1]}` : null
  }

  test('with trustProxyDepth=0, 5 wrong guesses strictly block attempt #6 pre-auth (no brute-force bypass)', async () => {
    installRealRateLimiter(0)

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await submitLogin(`wrong-${attempt}`)
      expect(res.status).toBe(401)
    }

    // Attempt #6 is rejected pre-auth before verifyPassword — even if the password is correct
    authServiceMock.verifyPassword.mockClear()
    const sixth = await submitLogin('correct-password')
    expect(sixth.status).toBe(429)
    expect(sixth.headers.get('Retry-After')).toBeTruthy()
    expect(authServiceMock.verifyPassword).not.toHaveBeenCalled()
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
  })

  test('with trustProxyDepth=0, a returning browser with its signed om_rl_client cookie still signs in after an anonymous flood', async () => {
    installRealRateLimiter(0)

    // Legitimate user signed in previously and received the HttpOnly signed om_rl_client cookie
    const initialLogin = await submitLogin('correct-password')
    expect(initialLogin.status).toBe(200)
    const returningCookie = extractRateLimitCookie(initialLogin)
    expect(returningCookie).toBeTruthy()
    expect(initialLogin.headers.get('set-cookie')).toMatch(/om_rl_client=[^;]+;.*HttpOnly/i)

    // Anonymous attacker floods the target email beyond both LOGIN (5) and LOGIN_IP (20) ceilings
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const res = await submitLogin(`wrong-${attempt}`)
      expect([401, 429]).toContain(res.status)
    }
    expect((await submitLogin('wrong-extra')).status).toBe(429)

    // Returning legitimate user presenting their valid signed cookie is isolated from global:<emailHash>
    const returningLogin = await submitLogin('correct-password', { cookie: returningCookie! })
    expect(returningLogin.status).toBe(200)

    // Returning browser still obeys the exact same 5/min pre-auth compound limit on its own bucket
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await submitLogin(`typo-${attempt}`, { cookie: returningCookie! })).status).toBe(401)
    }
    authServiceMock.verifyPassword.mockClear()
    const blockedReturning = await submitLogin('correct-password', { cookie: returningCookie! })
    expect(blockedReturning.status).toBe(429)
    expect(authServiceMock.verifyPassword).not.toHaveBeenCalled()
  })

  test('with trustProxyDepth=0, forged or wrong-email om_rl_client cookies cannot bypass global:<emailHash> blocking', async () => {
    installRealRateLimiter(0)

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await submitLogin(`wrong-${attempt}`)).status).toBe(401)
    }

    const forgedCookie = `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=v2.${'1'.repeat(32)}.1.${'2'.repeat(64)}`
    const otherEmailCookie = `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${createAuthRateLimitClientToken('attacker@example.test', '1')}`

    authServiceMock.verifyPassword.mockClear()
    expect((await submitLogin('correct-password', { cookie: forgedCookie })).status).toBe(429)
    expect((await submitLogin('correct-password', { cookie: otherEmailCookie })).status).toBe(429)
    expect(authServiceMock.verifyPassword).not.toHaveBeenCalled()
  })

  test('with a trusted clientIp (trustProxyDepth=1), normal pre-auth IP+compound blocking is unchanged', async () => {
    installRealRateLimiter(1)
    const attackerHeaders = { 'x-forwarded-for': '198.51.100.25' }
    const victimHeaders = { 'x-forwarded-for': '203.0.113.42' }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await submitLogin(`wrong-${attempt}`, attackerHeaders)).status).toBe(401)
    }

    // 6th request from the same trusted IP is blocked pre-auth even with the correct password
    authServiceMock.verifyPassword.mockClear()
    const blocked = await submitLogin('correct-password', attackerHeaders)
    expect(blocked.status).toBe(429)
    expect(authServiceMock.verifyPassword).not.toHaveBeenCalled()

    // Legitimate user from another IP is unaffected and succeeds
    const legitimate = await submitLogin('correct-password', victimHeaders)
    expect(legitimate.status).toBe(200)
  })

  test('groups rotating IPv6 addresses within one /64 into the same 5-attempt compound and 20-attempt IP buckets (issue #13907)', async () => {
    installRealRateLimiter(1)

    // 5 wrong attempts from 5 distinct host addresses within the same /64 prefix
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await submitLogin(`wrong-${attempt}`, {
        'x-forwarded-for': `2001:db8:1390:7::${attempt.toString(16)}`,
      })
      expect(res.status).toBe(401)
    }

    // 6th attempt from yet another host address in the SAME /64 hits 429 pre-auth
    authServiceMock.verifyPassword.mockClear()
    const sixth = await submitLogin('wrong-6', {
      'x-forwarded-for': '2001:db8:1390:7:dead:beef:cafe:1234',
    })
    expect(sixth.status).toBe(429)
    expect(sixth.headers.get('X-RateLimit-Limit')).toBe('5')
    expect(authServiceMock.verifyPassword).not.toHaveBeenCalled()

    // IPv4-mapped IPv6 shares the exact same bucket as the underlying IPv4 address
    const mappedEmail = `mapped-${randomUUID()}@example.test`
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await POST(new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'x-forwarded-for': attempt % 2 === 0 ? '::ffff:198.51.100.77' : '198.51.100.77' },
        body: makeFormData({ email: mappedEmail, password: `wrong-${attempt}` }),
      }))
      expect(res.status).toBe(401)
    }
    const mappedBlocked = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '0:0:0:0:0:ffff:c633:644d' },
      body: makeFormData({ email: mappedEmail, password: 'wrong-6' }),
    }))
    expect(mappedBlocked.status).toBe(429)
  })

  test('slows distributed guesses across distinct IPv6 /64 prefixes per account without locking out returning staff browsers (issue #13907)', async () => {
    installRealRateLimiter(1)

    // Returning staff browser obtains its HMAC-signed om_rl_client cookie on a normal sign-in
    const initial = await submitLogin('correct-password', { 'x-forwarded-for': '203.0.113.10' })
    expect(initial.status).toBe(200)
    const returningCookie = extractRateLimitCookie(initial)
    expect(returningCookie).toBeTruthy()

    // Attacker distributes 15 wrong attempts across 15 distinct /64 prefixes (bypassing per-IP and compound limits)
    for (let prefix = 1; prefix <= 15; prefix += 1) {
      const res = await submitLogin(`wrong-${prefix}`, {
        'x-forwarded-for': `2001:db8:a:${prefix.toString(16)}::1`,
      })
      expect(res.status).toBe(401)
    }

    // Attempt #16 from a brand-new /64 prefix is refused even with the right password,
    // and looks exactly like a wrong password
    const distributedBlocked = await submitLogin('correct-password', {
      'x-forwarded-for': '2001:db8:a:10::1',
    })
    expect(distributedBlocked.status).toBe(401)
    expect(await distributedBlocked.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(distributedBlocked.headers.get('X-RateLimit-Limit')).toBeNull()

    // A different staff account from that same new /64 prefix is unaffected
    const otherEmail = `other-${randomUUID()}@example.test`
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([
      { id: 2, email: otherEmail, passwordHash: 'hash', tenantId, organizationId: orgId },
    ])
    const otherRes = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '2001:db8:a:10::2' },
      body: makeFormData({ email: otherEmail, password: 'correct-password' }),
    }))
    expect(otherRes.status).toBe(200)

    // Legitimate returning staff browser (carrying valid om_rl_client cookie) is NOT locked out and clears the account counter on success
    const returningRes = await submitLogin('correct-password', {
      'x-forwarded-for': '203.0.113.10',
      cookie: returningCookie!,
    })
    expect(returningRes.status).toBe(200)

    // After legitimate sign-in cleared the account counter, a fresh device can also sign in (no permanent lockout)
    const freshDevice = await submitLogin('correct-password', {
      'x-forwarded-for': '2001:db8:b:1::1',
    })
    expect(freshDevice.status).toBe(200)
  })

  describe('accounts that share an address across tenants (issue #14643)', () => {
    const ACCOUNT_LIMIT = 15
    let accountA: { id: string; email: string; passwordHash: string; tenantId: string; organizationId: string }
    let accountB: typeof accountA
    let passwords: Record<string, string>
    let nextAddress: number

    beforeEach(() => {
      nextAddress = 0
      accountA = { id: randomUUID(), email, passwordHash: 'hash-a', tenantId: randomUUID(), organizationId: orgId }
      accountB = { id: randomUUID(), email, passwordHash: 'hash-b', tenantId: randomUUID(), organizationId: orgId }
      passwords = { [accountA.id]: 'password-a', [accountB.id]: 'password-b' }
      const accounts = [accountA, accountB]
      authServiceMock.findUsersByEmail.mockImplementation((async () => accounts) as never)
      authServiceMock.findUserByEmailAndTenant.mockImplementation((
        async (_email: string, requestedTenantId: string) => accounts.find((account) => account.tenantId === requestedTenantId) ?? null
      ) as never)
      authServiceMock.verifyPassword.mockImplementation((
        async (user: { id: string } | null, password: string) => user !== null && passwords[user.id] === password
      ) as never)
      installRealRateLimiter(1)
    })

    afterEach(() => {
      authServiceMock.findUsersByEmail.mockImplementation(async (address: string) => (
        [{ id: 1, email: address, passwordHash: 'hash', tenantId, organizationId: orgId }]
      ))
      authServiceMock.findUserByEmailAndTenant.mockImplementation(async (address: string) => (
        { id: 1, email: address, passwordHash: 'hash', tenantId, organizationId: orgId }
      ))
    })

    function signIn(password: string, options: { tenant?: string; cookie?: string | null } = {}) {
      nextAddress += 1
      return POST(new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: {
          'x-forwarded-for': `198.51.${Math.floor(nextAddress / 250)}.${(nextAddress % 250) + 1}`,
          ...(options.cookie ? { cookie: options.cookie } : {}),
        },
        body: makeFormData({ email, password, ...(options.tenant ? { tenantId: options.tenant } : {}) }),
      }))
    }

    async function guessAccountB(count: number, options: { tenant?: string; cookie?: string | null } = {}) {
      for (let attempt = 0; attempt < count; attempt += 1) {
        expect((await signIn(`wrong-${attempt}`, options)).status).toBe(401)
      }
    }

    test.each([
      { withTenant: true, withCookie: true },
      { withTenant: true, withCookie: false },
      { withTenant: false, withCookie: true },
      { withTenant: false, withCookie: false },
    ])('sign-ins to one account do not extend guessing on the other (tenant ID: $withTenant, cookie: $withCookie)', async ({ withTenant, withCookie }) => {
      const tenant = withTenant ? accountB.tenantId : undefined
      const signInToA = async () => {
        const response = await signIn('password-a', { tenant: accountA.tenantId })
        expect(response.status).toBe(200)
        return extractRateLimitCookie(response)
      }
      let cookie = await signInToA()
      for (let attempt = 0; attempt < ACCOUNT_LIMIT; attempt += 1) {
        expect((await signIn(`wrong-${attempt}`, { tenant, cookie: withCookie ? cookie : null })).status).toBe(401)
        cookie = await signInToA()
      }

      const refusedCookie = withCookie ? cookie : null
      expect((await signIn('password-b', { tenant: accountB.tenantId, cookie: refusedCookie })).status).toBe(401)
      expect((await signIn('password-b', { cookie: refusedCookie })).status).toBe(401)
      expect((await signIn('password-a')).status).toBe(200)
    })

    test('an account that did not match loses its attempt when another account signs in', async () => {
      for (let attempt = 0; attempt < ACCOUNT_LIMIT; attempt += 1) {
        expect((await signIn('password-a')).status).toBe(200)
      }
      expect((await signIn('password-b', { tenant: accountB.tenantId })).status).toBe(401)
    })

    test('a matching password gives the attempt back', async () => {
      await guessAccountB(ACCOUNT_LIMIT - 1, { tenant: accountB.tenantId })
      authServiceMock.createSession.mockRejectedValueOnce(new AuthSessionRejectedError() as never)
      expect((await signIn('password-b', { tenant: accountB.tenantId })).status).toBe(401)
      expect((await signIn('password-b', { tenant: accountB.tenantId })).status).toBe(200)
    })

    test('parallel requests cannot check more passwords than the limit allows', async () => {
      const requestCount = ACCOUNT_LIMIT * 2
      let release: () => void = () => undefined
      const allArrived = new Promise<void>((resolve) => { release = resolve })
      let arrived = 0
      authServiceMock.verifyPassword.mockImplementation((async () => {
        arrived += 1
        if (arrived === requestCount) release()
        await allArrived
        return true
      }) as never)

      const responses = await Promise.all(
        Array.from({ length: requestCount }, () => signIn('password-b', { tenant: accountB.tenantId })),
      )
      expect(responses.filter((response) => response.status === 200)).toHaveLength(ACCOUNT_LIMIT)
      expect(responses.filter((response) => response.status === 401)).toHaveLength(requestCount - ACCOUNT_LIMIT)
    })

    test('a limited account does not reveal that a password also matches it', async () => {
      await guessAccountB(ACCOUNT_LIMIT, { tenant: accountB.tenantId })
      passwords[accountB.id] = 'password-a'
      expect((await signIn('password-a')).status).toBe(200)
    })

    test('a browser that signed in to an account keeps access while that account is limited', async () => {
      const cookie = extractRateLimitCookie(await signIn('password-b', { tenant: accountB.tenantId }))
      await guessAccountB(ACCOUNT_LIMIT, { tenant: accountB.tenantId })
      expect((await signIn('password-b', { tenant: accountB.tenantId })).status).toBe(401)
      expect((await signIn('password-b', { cookie })).status).toBe(200)
    })

    test('a browser that signed in to both accounts keeps access to both while they are limited', async () => {
      const first = extractRateLimitCookie(await signIn('password-a', { tenant: accountA.tenantId }))
      const both = extractRateLimitCookie(await signIn('password-b', { tenant: accountB.tenantId, cookie: first }))
      for (let attempt = 0; attempt < ACCOUNT_LIMIT; attempt += 1) await signIn(`wrong-${attempt}`)

      expect((await signIn('password-a')).status).toBe(401)
      expect((await signIn('password-b')).status).toBe(401)
      expect((await signIn('password-a', { cookie: both })).status).toBe(200)
      expect((await signIn('password-b', { cookie: both })).status).toBe(200)
    })

    test('a returning browser has a limit of its own, which a successful sign-in clears', async () => {
      const tenant = accountB.tenantId
      const cookie = extractRateLimitCookie(await signIn('password-b', { tenant }))
      await guessAccountB(ACCOUNT_LIMIT - 1, { tenant, cookie })
      expect((await signIn('password-b', { tenant, cookie })).status).toBe(200)
      await guessAccountB(ACCOUNT_LIMIT, { tenant, cookie })
      expect((await signIn('password-b', { tenant, cookie })).status).toBe(401)
      expect((await signIn('password-b', { tenant })).status).toBe(200)
    })

    test.each([true, false])('answers 503 without a session when only the account counter is unavailable (tenant ID: %s)', async (withTenant) => {
      process.env.RATE_LIMIT_LOGIN_REQUIRE_SHARED = 'true'
      const service = mockSharedService!
      const consume = service.consume.bind(service)
      jest.spyOn(service, 'consume').mockImplementation(async (key, config, points) => {
        const result = await consume(key, { ...config, requireShared: false }, points)
        return config.keyPrefix === 'login-account' ? { ...result, degraded: true } : { ...result, degraded: false }
      })
      const response = await signIn('password-b', { tenant: withTenant ? accountB.tenantId : undefined })
      expect(response.status).toBe(503)
      expect(authServiceMock.verifyPassword).not.toHaveBeenCalled()
      expect(authServiceMock.createSession).not.toHaveBeenCalled()
    })
  })
})

describe('POST /api/auth/login device identity cookie', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, OM_AUTH_SIGN_IN_DURABLE_EVENTS: 'true' })
    registerApiInterceptors([])
    jest.clearAllMocks()
    mockTenantLookup.mockResolvedValue({ id: tenantId })
    jest.mocked(checkAuthRateLimit).mockResolvedValue({ error: null, compoundKey: null })
    authServiceMock.verifyPassword.mockResolvedValue(true)
  })

  afterEach(() => jest.restoreAllMocks())

  test('mints om_device_id cookie and emits deviceId on durable login success, reuses valid cookie, and replaces forged cookie', async () => {
    const first = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'user-agent': 'Firefox/132 on Linux' },
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(first.status).toBe(200)
    const firstSetCookie = first.headers.get('set-cookie') ?? ''
    const match = firstSetCookie.match(new RegExp(`${AUTH_DEVICE_COOKIE}=([^;,]+)`))
    expect(match).toBeTruthy()
    expect(firstSetCookie).toMatch(/om_device_id=v1\.[a-f0-9]{32}\.[a-f0-9]{64};.*Path=\/api;.*HttpOnly;.*SameSite=lax/i)
    const firstDeviceId = match![1].split('.')[1]
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.success',
      expect.objectContaining({ deviceId: firstDeviceId }),
      expect.objectContaining({ persistent: true }),
    )

    jest.mocked(emitAuthEvent).mockClear()
    const second = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'user-agent': 'Firefox/132 on Linux',
        cookie: `${AUTH_DEVICE_COOKIE}=${match![1]}`,
      },
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(second.status).toBe(200)
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.success',
      expect.objectContaining({ deviceId: firstDeviceId }),
      expect.objectContaining({ persistent: true }),
    )

    jest.mocked(emitAuthEvent).mockClear()
    const forgedId = 'a'.repeat(32)
    const forged = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'user-agent': 'Firefox/132 on Linux',
        cookie: `${AUTH_DEVICE_COOKIE}=v1.${forgedId}.${'0'.repeat(64)}`,
      },
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(forged.status).toBe(200)
    const forgedCall = jest.mocked(emitAuthEvent).mock.calls.find(([ev]) => ev === 'auth.login.success')
    expect(forgedCall).toBeDefined()
    const emittedDeviceId = (forgedCall![1] as { deviceId?: string }).deviceId
    expect(emittedDeviceId).toMatch(/^[a-f0-9]{32}$/)
    expect(emittedDeviceId).not.toBe(forgedId)
  })

  test('never sets om_device_id cookie on failed login', async () => {
    const existing = createAuthDeviceToken()!
    authServiceMock.verifyPassword.mockResolvedValueOnce(false)
    const failed = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { cookie: `${AUTH_DEVICE_COOKIE}=${existing.token}` },
      body: makeFormData({ email: 'user@example.com', password: 'wrongpass' }),
    }))
    expect(failed.status).toBe(401)
    expect(failed.headers.get('set-cookie')).toBeNull()
  })

  test('defers om_device_id cookie and omits deviceId from auth.login.success while MFA is pending', async () => {
    registerApiInterceptors([
      {
        moduleId: 'security',
        interceptors: [
          {
            id: 'security.auth.login.mfa-challenge',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return {
                replace: {
                  ok: true,
                  mfa_required: true,
                  challenge_id: 'challenge-1',
                  token: 'mfa-pending-token',
                },
              }
            },
          },
        ],
      },
    ])

    const pending = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'user-agent': 'Firefox/132 on Linux' },
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(pending.status).toBe(200)
    const setCookie = pending.headers.get('set-cookie') ?? ''
    expect(setCookie).not.toContain(`${AUTH_DEVICE_COOKIE}=`)
    const successCall = jest.mocked(emitAuthEvent).mock.calls.find(([ev]) => ev === 'auth.login.success')
    expect(successCall).toBeDefined()
    expect(successCall![1]).toMatchObject({ mfaPending: true })
    expect(successCall![1]).not.toHaveProperty('deviceId')

    jest.mocked(emitAuthEvent).mockClear()
    const existing = createAuthDeviceToken()!
    const returningPending = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'user-agent': 'Firefox/132 on Linux',
        cookie: `${AUTH_DEVICE_COOKIE}=${existing.token}`,
      },
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(returningPending.status).toBe(200)
    expect(returningPending.headers.get('set-cookie') ?? '').not.toContain(`${AUTH_DEVICE_COOKIE}=`)
    const returningCall = jest.mocked(emitAuthEvent).mock.calls.find(([ev]) => ev === 'auth.login.success')
    expect(returningCall![1]).toMatchObject({ mfaPending: true, deviceId: existing.deviceId })
  })
})
