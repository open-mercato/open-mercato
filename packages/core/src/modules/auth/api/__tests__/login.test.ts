/** @jest-environment node */
import { randomUUID } from 'crypto'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { POST } from '@open-mercato/core/modules/auth/api/login'
import { AuthSessionRejectedError } from '@open-mercato/core/modules/auth/lib/sessionEligibility'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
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
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { NextResponse } from 'next/server'

const tenantId = randomUUID()
const orgId = randomUUID()
const mockTenantLookup = jest.fn(async () => ({ id: tenantId }))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockTenantLookup(...args as []),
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

jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({ signJwt: () => 'jwt-token' }))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
  resetAuthRateLimit: jest.fn(async () => undefined),
}))

const mockReportError = jest.fn()

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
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
      ['auth.login.success', { id: expect.any(String), email: 'user@example.com', tenantId, organizationId: orgId }],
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

  test('offers the password for an opportunistic rehash after a successful login', async () => {
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(response.status).toBe(200)
    expect(authServiceMock.rehashPasswordIfNeeded).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'user@example.com' }),
      'secret',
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
  })

  test('returns the existing generic 401 when session eligibility changes after password verification', async () => {
    authServiceMock.createSession.mockRejectedValueOnce(new AuthSessionRejectedError())
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(response.headers.get('set-cookie')).toBeNull()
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
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([deactivated] as never)
    authServiceMock.verifyPassword.mockResolvedValueOnce(true as never)

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    })

    const res = await POST(req)
    expect(res.status).toBe(401)
    // Must be indistinguishable from a wrong password so the response never reveals
    // that the account exists but is deactivated.
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(authServiceMock.createSession).not.toHaveBeenCalled()

    // The audit stream is a different audience than the caller: it MUST be able to tell
    // a disabled account apart from a mistyped password.
    const { emitAuthEvent } = await import('@open-mercato/core/modules/auth/events')
    expect(emitAuthEvent as jest.Mock).toHaveBeenCalledWith(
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
    const { emitAuthEvent } = await import('@open-mercato/core/modules/auth/events')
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
    const { emitAuthEvent } = await import('@open-mercato/core/modules/auth/events')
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
    const { emitAuthEvent } = await import('@open-mercato/core/modules/auth/events')
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.failed',
      expect.objectContaining({ reason: 'role_denied', userId: '1', tenantId }),
      expect.objectContaining({ tenantId, persistent: true }),
    )
  })

  test('preserves the successful response when event enqueue fails and reports a safe error', async () => {
    const { emitAuthEvent } = await import('@open-mercato/core/modules/auth/events')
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
    const { emitAuthEvent } = await import('@open-mercato/core/modules/auth/events')
    expect(emitAuthEvent as jest.Mock).not.toHaveBeenCalledWith('auth.login.success', expect.anything(), expect.anything())
    expect(emitAuthEvent as jest.Mock).toHaveBeenCalledWith(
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

  test('an email registered in multiple tenants returns a uniform 401, never a 400 tenant oracle', async () => {
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([
      { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
      { id: 2, email: 'user@example.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: orgId },
    ])

    const res = await POST(loginRequest())
    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body).toEqual({ ok: false, error: 'Invalid email or password' })

    // The ambiguous match must not resolve a single user; the password check
    // still runs (against a null user) so latency matches the other failures.
    expect(authServiceMock.verifyPassword).toHaveBeenCalledWith(null, 'secret')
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

    // Multi-tenant ambiguous match
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([
      { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
      { id: 2, email: 'user@example.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: orgId },
    ])
    const multiTenantRes = await POST(loginRequest())
    const multiTenantBody = await multiTenantRes.json()

    expect(unknownRes.status).toBe(401)
    expect(wrongPasswordRes.status).toBe(401)
    expect(multiTenantRes.status).toBe(401)
    expect(unknownBody).toEqual({ ok: false, error: 'Invalid email or password' })
    expect(wrongPasswordBody).toEqual(unknownBody)
    expect(multiTenantBody).toEqual(unknownBody)
  })

  test('always runs the password comparison even for an unknown email (timing equalizer)', async () => {
    authServiceMock.findUsersByEmail.mockResolvedValueOnce([])
    const res = await POST(loginRequest())
    expect(res.status).toBe(401)
    expect(authServiceMock.verifyPassword).toHaveBeenCalledWith(null, 'secret')
  })
})

describe('POST /api/auth/login — password work profile across rejections', () => {
  const realVerify = (user: unknown, password: string) =>
    new AuthService({} as never).verifyPassword(user as never, password)
  let storedHash = ''

  beforeAll(async () => {
    storedHash = await bcryptHash('secret', 4)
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
      hash: jest.fn(async () => '$argon2id$v=19$m=1024,t=1,p=1$AQEBAQEBAQEBAQEBAQEBAQ$AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI'),
      verify: jest.fn(async () => false),
    }
    setPasswordHasher(createPasswordHasher(
      { algorithm: 'argon2id', bcryptCost: 4, argon2id: { memoryCost: 1024, timeCost: 1, parallelism: 1 } },
      { loadArgon2: async () => argon2 },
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

  test('a correct password on a deactivated or inactive-tenant account costs the same as a wrong password', async () => {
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

    expect(wrongPassword).toEqual({ status: 401, work: { argon2Hash: 1, argon2Verify: 1, bcrypt: 1 } })
    expect(unknownAccount).toEqual(wrongPassword)
    expect(deactivated).toEqual(wrongPassword)
    expect(inactiveTenant).toEqual(wrongPassword)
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
})
