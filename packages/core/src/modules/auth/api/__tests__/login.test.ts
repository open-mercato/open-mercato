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
