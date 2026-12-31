/** @jest-environment node */
import { randomUUID } from 'crypto'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { POST } from '@open-mercato/core/modules/auth/api/login'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'
import { AuthSessionRejectedError } from '@open-mercato/core/modules/auth/lib/sessionEligibility'
import { checkAuthRateLimit, resetAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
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
    registerApiInterceptors([])
    jest.clearAllMocks()
    mockTenantLookup.mockResolvedValue({ id: tenantId })
    jest.mocked(checkAuthRateLimit).mockImplementation(async ({ compoundConfig }) => ({
      error: null,
      compoundKey: compoundConfig ? 'login-key' : null,
    }))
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
    expect(authServiceMock.createSession).not.toHaveBeenCalled()
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  test('records successful password bookkeeping after session eligibility succeeds', async () => {
    authServiceMock.createSession.mockImplementationOnce(async () => {
      expect(authServiceMock.updateLastLoginAt).not.toHaveBeenCalled()
      expect(resetAuthRateLimit).not.toHaveBeenCalled()
      return { session: { id: 'session-1' }, token: 'session-token' }
    })
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'secret' }),
    }))
    expect(response.status).toBe(200)
    expect(authServiceMock.updateLastLoginAt).toHaveBeenCalledTimes(1)
    expect(resetAuthRateLimit).toHaveBeenCalledWith('login-key', expect.objectContaining({ keyPrefix: 'login' }))
  })

  test('audits a wrong password as invalid_password', async () => {
    authServiceMock.verifyPassword.mockResolvedValueOnce(false as never)
    const response = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      body: makeFormData({ email: 'user@example.com', password: 'wrongpass' }),
    }))
    expect(response.status).toBe(401)
    expect(authServiceMock.updateLastLoginAt).not.toHaveBeenCalled()
    expect(emitAuthEvent).toHaveBeenCalledWith('auth.login.failed', {
      email: 'user@example.com',
      reason: 'invalid_password',
    })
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
    expect(resetAuthRateLimit).not.toHaveBeenCalled()
    expect(emitAuthEvent).toHaveBeenCalledTimes(1)
    expect(emitAuthEvent).toHaveBeenCalledWith('auth.login.failed', {
      email: 'user@example.com',
      reason: 'account_deactivated',
    })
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
    expect(resetAuthRateLimit).not.toHaveBeenCalled()
    expect(emitAuthEvent).toHaveBeenCalledTimes(1)
    expect(emitAuthEvent).toHaveBeenCalledWith('auth.login.failed', {
      email: 'user@example.com',
      reason: 'account_deactivated',
    })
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
    expect(emitAuthEvent).not.toHaveBeenCalledWith('auth.login.success', expect.anything())
    expect(emitAuthEvent).toHaveBeenCalledWith(
      'auth.login.failed',
      expect.objectContaining({ email: 'user@example.com', reason: 'after_interceptor_failed' }),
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
<<<<<<< HEAD
=======

  test('runs the same tenant eligibility query across unknown, multi-tenant, deactivated, inactive-tenant, tenantless, and wrong-password failures (#13969)', async () => {
    const sentinelTenantId = '00000000-0000-0000-0000-000000000000'
    const cases: Array<{
      name: string
      setup: () => void
      request: () => Request
      expectedTenantLookupId: string
    }> = [
      {
        name: 'existing user wrong password',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce({ id: tenantId })
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([
            { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
          ])
          authServiceMock.verifyPassword.mockResolvedValueOnce(false)
        },
        request: () => loginRequest(),
        expectedTenantLookupId: tenantId,
      },
      {
        name: 'unknown email without tenantId',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce(null as never)
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([])
          authServiceMock.verifyPassword.mockResolvedValueOnce(false)
        },
        request: () => loginRequest(),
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
        expectedTenantLookupId: tenantId,
      },
      {
        name: 'multi-tenant ambiguous email',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce(null as never)
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([
            { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId },
            { id: 2, email: 'user@example.com', passwordHash: 'h2', tenantId: randomUUID(), organizationId: orgId },
          ])
          authServiceMock.verifyPassword.mockResolvedValueOnce(false)
        },
        request: () => loginRequest(),
        expectedTenantLookupId: sentinelTenantId,
      },
      {
        name: 'deactivated user',
        setup: () => {
          mockTenantLookup.mockResolvedValueOnce({ id: tenantId })
          authServiceMock.findUsersByEmail.mockResolvedValueOnce([
            { id: 1, email: 'user@example.com', passwordHash: 'h1', tenantId, organizationId: orgId, isConfirmed: false } as never,
          ])
          authServiceMock.verifyPassword.mockResolvedValueOnce(true)
        },
        request: () => loginRequest(),
        expectedTenantLookupId: tenantId,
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
        expectedTenantLookupId: sentinelTenantId,
      },
    ]

    for (const testCase of cases) {
      mockTenantLookup.mockClear()
      authServiceMock.verifyPassword.mockClear()
      authServiceMock.createSession.mockClear()
      testCase.setup()

      const res = await POST(testCase.request())
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ ok: false, error: 'Invalid email or password' })
      expect(authServiceMock.verifyPassword).toHaveBeenCalledTimes(1)
      expect(mockTenantLookup).toHaveBeenCalledTimes(1)
      expect(mockTenantLookup).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { id: testCase.expectedTenantLookupId, isActive: true, deletedAt: null },
        { fields: ['id'], refresh: true },
      )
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

    expect(wrongPassword).toEqual({ status: 401, work: { argon2Hash: scheduleMode === 'padding' ? 1 : 2, argon2Verify: scheduleMode === 'padding' ? 1 : 2, bcrypt: 1 } })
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

  test('answers a saturated default bcrypt queue with 503 and Retry-After for both existing and unknown accounts', async () => {
    const releases: Array<() => void> = []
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
            releases.push(() => resolve(false))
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
          mockSharedService.delete(accountHash, {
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

    const forgedCookie = `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=v1.${'1'.repeat(32)}.${'2'.repeat(64)}`
    const otherEmailCookie = `${AUTH_RATE_LIMIT_CLIENT_COOKIE}=${createAuthRateLimitClientToken('attacker@example.test')}`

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

    // Attempt #16 from a brand-new /64 prefix hits the per-account slowdown limit (429) pre-auth
    authServiceMock.verifyPassword.mockClear()
    const distributedBlocked = await submitLogin('wrong-16', {
      'x-forwarded-for': '2001:db8:a:10::1',
    })
    expect(distributedBlocked.status).toBe(429)
    expect(distributedBlocked.headers.get('X-RateLimit-Limit')).toBe('15')
    // Must stay blocked for the remainder of the 300s window rather than shortening TTL via blockDuration < duration
    expect(Number(distributedBlocked.headers.get('Retry-After'))).toBeGreaterThan(60)
    expect(authServiceMock.verifyPassword).not.toHaveBeenCalled()

    // A different staff account from that same new /64 prefix is unaffected
    const otherRes = await POST(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '2001:db8:a:10::2' },
      body: makeFormData({ email: `other-${randomUUID()}@example.test`, password: 'wrong-password' }),
    }))
    expect(otherRes.status).toBe(401)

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
>>>>>>> acd6fa07a0 (fix(auth): run bcrypt password checks in worker pool behind concurrency limit (#13968) (#14574))
})
