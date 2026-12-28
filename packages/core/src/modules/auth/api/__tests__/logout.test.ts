/** @jest-environment node */
import { signJwt } from '@open-mercato/shared/lib/auth/jwt'

const refreshFromSessionToken = jest.fn()
const deleteSessionById = jest.fn()
const deleteSessionByToken = jest.fn()
const deleteSessionByTokenWithResult = jest.fn().mockResolvedValue(true)
const containerResolve = jest.fn((name: string) => {
  if (name === 'authService') {
    return { deleteSessionById, deleteSessionByToken, deleteSessionByTokenWithResult, refreshFromSessionToken }
  }
  return null
})
const createRequestContainer = jest.fn(async () => ({ resolve: containerResolve }))
const mockReportError = jest.fn()
const mockEmitAuthEvent = jest.fn(async (_eventId: string, _payload: Record<string, unknown>, _options?: Record<string, unknown>) => undefined)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: (eventId: string, payload: Record<string, unknown>, options?: Record<string, unknown>) =>
    mockEmitAuthEvent(eventId, payload, options),
}))

jest.mock('@open-mercato/core/modules/auth/lib/requestRedirect', () => {
  const { NextResponse } = require('next/server')
  return {
    buildSafeRedirectResponse: (_req: Request, path: string, status = 307) =>
      new NextResponse(null, { status, headers: { Location: `http://localhost${path}` } }),
  }
})

import * as logoutRoute from '@open-mercato/core/modules/auth/api/logout'
import { POST } from '@open-mercato/core/modules/auth/api/logout'

beforeAll(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-unit-tests'
})

const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const logoutEventOptions = {
  persistent: true,
  tenantId: 'tttttttt-tttt-4ttt-8ttt-tttttttttttt',
  organizationId: 'oooooooo-oooo-4ooo-8ooo-oooooooooooo',
}

function buildAuthToken(overrides: Record<string, unknown> = {}): string {
  return signJwt({
    sub: userId,
    sid: sessionId,
    tenantId: logoutEventOptions.tenantId,
    orgId: logoutEventOptions.organizationId,
    email: 'user@example.test',
    roles: ['admin'],
    ...overrides,
  })
}

function buildCookieHeader(parts: Record<string, string>): string {
  return Object.entries(parts)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

describe('POST /api/auth/logout — session revocation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    refreshFromSessionToken.mockResolvedValue(null)
  })

  it('revokes the session referenced by the auth_token JWT sid claim', async () => {
    const authToken = buildAuthToken()
    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: authToken }) },
    })

    const res = await POST(req)

    expect(deleteSessionById).toHaveBeenCalledWith(sessionId)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('http://localhost/login')
    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('auth_token=;')
    expect(setCookie).toContain('session_token=;')
  })

  it.each(['Bearer', 'bearer', 'BEARER'])('revokes a %s-only authenticated session', async (scheme) => {
    const res = await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { authorization: `${scheme} ${buildAuthToken()}` },
    }))

    expect(deleteSessionById).toHaveBeenCalledWith(sessionId)
    expect(deleteSessionByToken).not.toHaveBeenCalled()
    expect(res.status).toBe(303)
    expect(mockEmitAuthEvent).toHaveBeenCalledWith('auth.logout', expect.objectContaining({
      id: userId,
      sessionId,
      sessionRevoked: true,
    }), logoutEventOptions)
  })

  it('prefers bearer credentials over an unrelated auth cookie, like staff authentication', async () => {
    const cookieSessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${buildAuthToken()}`,
        cookie: buildCookieHeader({ auth_token: buildAuthToken({
          sid: cookieSessionId,
          tenantId: 'different-tenant',
          orgId: 'different-organization',
        }) }),
      },
    }))

    expect(deleteSessionById).toHaveBeenCalledTimes(1)
    expect(deleteSessionById).toHaveBeenCalledWith(sessionId)
    expect(mockEmitAuthEvent).toHaveBeenCalledWith(
      'auth.logout',
      expect.objectContaining({ id: userId, sessionId }),
      logoutEventOptions,
    )
  })

  it.each([
    'invalid-token',
    { type: 'customer' },
    { sid: undefined },
    { exp: 1 },
  ])('does not revoke sessions from an unusable bearer token', async (token) => {
    const res = await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { authorization: `Bearer ${typeof token === 'string' ? token : buildAuthToken(token)}` },
    }))

    expect(deleteSessionById).not.toHaveBeenCalled()
    expect(deleteSessionByToken).not.toHaveBeenCalled()
    expect(res.status).toBe(303)
  })

  it('revokes the remember-me session_token cookie as well when present', async () => {
    const authToken = buildAuthToken()
    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        cookie: buildCookieHeader({ auth_token: authToken, session_token: 'remember-me-token' }),
      },
    })

    await POST(req)

    expect(deleteSessionById).toHaveBeenCalledWith(sessionId)
    expect(deleteSessionByToken).toHaveBeenCalledWith('remember-me-token')
  })

  it('only redirects a request that carries no session cookies, so a cross-site form cannot clear them', async () => {
    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: '' },
    })

    const res = await POST(req)

    expect(deleteSessionById).not.toHaveBeenCalled()
    expect(deleteSessionByToken).not.toHaveBeenCalled()
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('http://localhost/login')
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  it('revokes the remember-me session_token when the access token cookie has already expired', async () => {
    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ session_token: 'remember-me-token' }) },
    })

    const res = await POST(req)

    expect(deleteSessionById).not.toHaveBeenCalled()
    expect(deleteSessionByToken).toHaveBeenCalledWith('remember-me-token')
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('http://localhost/login')
    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('auth_token=;')
    expect(setCookie).toContain('session_token=;')
    expect(setCookie).toContain('om_selected_org=;')
    expect(setCookie).toContain('om_selected_tenant=;')
  })

  it('revokes the remember-me session_token when the access token no longer verifies', async () => {
    const expiredToken = signJwt({ sub: userId, sid: sessionId, exp: Math.floor(Date.now() / 1000) - 60 })
    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: expiredToken, session_token: 'remember-me-token' }) },
    })

    const res = await POST(req)

    expect(deleteSessionById).not.toHaveBeenCalled()
    expect(deleteSessionByToken).toHaveBeenCalledWith('remember-me-token')
    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('auth_token=;')
    expect(setCookie).toContain('session_token=;')
  })

  it('reports a failed revocation and still clears both cookies', async () => {
    const failure = new Error('database unavailable')
    deleteSessionByToken.mockRejectedValueOnce(failure)

    const res = await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ session_token: 'remember-me-token' }) },
    }))

    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'auth', code: 'auth.logout_revoke_failed' })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('http://localhost/login')
    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('auth_token=;')
    expect(setCookie).toContain('session_token=;')
  })

  it('treats a session_token with a malformed %-escape as absent instead of 500ing', async () => {
    const authToken = buildAuthToken()
    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: authToken, session_token: '%E0%A4%A' }) },
    })

    const res = await POST(req)

    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('http://localhost/login')
    expect(deleteSessionById).toHaveBeenCalledWith(sessionId)
    expect(deleteSessionByToken).not.toHaveBeenCalled()
    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('auth_token=;')
    expect(setCookie).toContain('session_token=;')
  })

  it('expires the organization-scope cookies so the next user does not inherit "All organizations" (#7465)', async () => {
    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        cookie: buildCookieHeader({
          auth_token: buildAuthToken(),
          om_selected_org: '__all__',
          om_selected_tenant: 'tttttttt-tttt-4ttt-8ttt-tttttttttttt',
        }),
      },
    })

    const res = await POST(req)

    const expiredCookies = res.cookies.getAll().filter((cookie) => cookie.value === '' && cookie.maxAge === 0)
    expect(expiredCookies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'om_selected_org', path: '/' }),
      expect.objectContaining({ name: 'om_selected_tenant', path: '/' }),
    ]))
  })

  it('ignores an auth_token JWT that cannot be verified (expired / tampered)', async () => {
    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: 'not-a-valid-jwt' }) },
    })

    const res = await POST(req)

    expect(deleteSessionById).not.toHaveBeenCalled()
    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('auth_token=;')
  })

  it('ignores a customer token placed in auth_token and revokes nothing on its behalf', async () => {
    const customerToken = signJwt({
      sub: userId,
      sid: sessionId,
      type: 'customer',
      tenantId: 'tttttttt-tttt-4ttt-8ttt-tttttttttttt',
      orgId: 'oooooooo-oooo-4ooo-8ooo-oooooooooooo',
    })

    const res = await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: customerToken }) },
    }))

    expect(deleteSessionById).not.toHaveBeenCalled()
    expect(mockEmitAuthEvent).not.toHaveBeenCalled()
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=;')
  })

  it('ignores an auth_token JWT that is missing an sid claim (legacy token)', async () => {
    const legacyToken = signJwt({
      sub: userId,
      tenantId: 'tttttttt-tttt-4ttt-8ttt-tttttttttttt',
      orgId: 'oooooooo-oooo-4ooo-8ooo-oooooooooooo',
      email: 'user@example.test',
      roles: ['admin'],
    })

    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: legacyToken }) },
    })

    await POST(req)

    expect(deleteSessionById).not.toHaveBeenCalled()
  })
})

describe('POST /api/auth/logout — auth.logout event', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    refreshFromSessionToken.mockResolvedValue(null)
  })

  it('emits auth.logout with the identity carried by the auth_token', async () => {
    const req = new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: buildAuthToken() }) },
    })

    await POST(req)

    expect(mockEmitAuthEvent).toHaveBeenCalledWith('auth.logout', {
      id: userId,
      tenantId: 'tttttttt-tttt-4ttt-8ttt-tttttttttttt',
      organizationId: 'oooooooo-oooo-4ooo-8ooo-oooooooooooo',
      sessionId,
      sessionRevoked: true,
      at: expect.any(String),
    }, logoutEventOptions)
  })

  it.each(['missing', 'expired', 'invalid'])('emits for a valid refresh session with a %s access token', async (accessState) => {
    refreshFromSessionToken.mockResolvedValueOnce({
      user: { id: userId, tenantId: 'refresh-tenant', organizationId: 'refresh-org' },
      session: { id: sessionId },
    })
    const accessToken = accessState === 'expired'
      ? buildAuthToken({ sub: 'expired-user', exp: Math.floor(Date.now() / 1000) - 60 })
      : accessState === 'invalid' ? 'not-a-valid-jwt' : null
    await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ session_token: 'remember-me-token', ...(accessToken ? { auth_token: accessToken } : {}) }) },
    }))

    expect(refreshFromSessionToken).toHaveBeenCalledWith('remember-me-token')
    expect(deleteSessionByTokenWithResult).toHaveBeenCalledWith('remember-me-token')
    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)
    expect(mockEmitAuthEvent).toHaveBeenCalledWith('auth.logout', {
      id: userId, tenantId: 'refresh-tenant', organizationId: 'refresh-org', sessionId,
      sessionRevoked: true, at: expect.any(String),
    }, { persistent: true, tenantId: 'refresh-tenant', organizationId: 'refresh-org' })
    expect(refreshFromSessionToken.mock.invocationCallOrder[0]).toBeLessThan(deleteSessionByTokenWithResult.mock.invocationCallOrder[0])
  })

  it('keeps verified access identity authoritative when both cookies are present', async () => {
    await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: buildAuthToken(), session_token: 'remember-me-token' }) },
    }))
    expect(refreshFromSessionToken).not.toHaveBeenCalled()
    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)
    expect(mockEmitAuthEvent).toHaveBeenCalledWith('auth.logout', expect.objectContaining({ id: userId, sessionId }), logoutEventOptions)
  })

  it('reports a refresh-only revocation failure without emitting a logout event', async () => {
    refreshFromSessionToken.mockResolvedValueOnce({
      user: { id: userId, tenantId: 'refresh-tenant', organizationId: 'refresh-org' },
      session: { id: sessionId },
    })
    const failure = new Error('[internal] revocation failed')
    deleteSessionByTokenWithResult.mockRejectedValueOnce(failure)

    const response = await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST', headers: { cookie: buildCookieHeader({ session_token: 'remember-me-token' }) },
    }))

    expect(response.status).toBe(303)
    expect(response.headers.get('set-cookie')).toContain('session_token=;')
    expect(mockEmitAuthEvent).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'auth', code: 'auth.logout_revoke_failed' })
  })

  it('still revokes the refresh token if identity lookup fails', async () => {
    const failure = new Error('[internal] identity lookup failed')
    refreshFromSessionToken.mockRejectedValueOnce(failure)
    await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST', headers: { cookie: buildCookieHeader({ session_token: 'remember-me-token' }) },
    }))
    expect(deleteSessionByToken).toHaveBeenCalledWith('remember-me-token')
    expect(mockEmitAuthEvent).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'auth', code: 'auth.logout_identity_failed' })
  })

  it('reports sessionRevoked false when server-side revocation failed', async () => {
    deleteSessionById.mockRejectedValueOnce(new Error('database unavailable'))

    const res = await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: buildAuthToken() }) },
    }))

    expect(mockEmitAuthEvent).toHaveBeenCalledWith(
      'auth.logout',
      expect.objectContaining({ id: userId, sessionRevoked: false }),
      logoutEventOptions,
    )
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=;')
  })

  it('reports a null session id when the token predates the sid claim', async () => {
    const legacyToken = signJwt({
      sub: userId,
      tenantId: 'tttttttt-tttt-4ttt-8ttt-tttttttttttt',
      orgId: 'oooooooo-oooo-4ooo-8ooo-oooooooooooo',
      email: 'user@example.test',
      roles: ['admin'],
    })

    await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: legacyToken }) },
    }))

    expect(mockEmitAuthEvent).toHaveBeenCalledWith(
      'auth.logout',
      expect.objectContaining({ id: userId, sessionId: null }),
      logoutEventOptions,
    )
  })

  it('identifies the user by id only, keeping the email out of the durable payload', async () => {
    await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: buildAuthToken() }) },
    }))

    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)
    const payload = mockEmitAuthEvent.mock.calls[0]?.[1] as Record<string, unknown>
    expect(payload).not.toHaveProperty('email')
    expect(JSON.stringify(payload)).not.toContain('user@example.test')
  })

  it('does not emit when no verifiable auth_token identifies the caller', async () => {
    await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: 'not-a-valid-jwt', session_token: 'remember-me-token' }) },
    }))

    expect(mockEmitAuthEvent).not.toHaveBeenCalled()
  })

  it('still clears cookies when the event bus rejects', async () => {
    mockEmitAuthEvent.mockRejectedValueOnce(new Error('event bus down'))

    const res = await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: buildCookieHeader({ auth_token: buildAuthToken() }) },
    }))

    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('http://localhost/login')
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=;')
  })

  it('reads and clears __Host- session cookies with Secure when OM_SESSION_COOKIE_PREFIX=__Host-', async () => {
    const prev = process.env.OM_SESSION_COOKIE_PREFIX
    process.env.OM_SESSION_COOKIE_PREFIX = '__Host-'
    try {
      const res = await POST(new Request('https://app.example.test/api/auth/logout', {
        method: 'POST',
        headers: {
          cookie: `__Host-auth_token=${encodeURIComponent(buildAuthToken())}; __Host-session_token=prefixed-refresh`,
        },
      }))

      expect(res.status).toBe(303)
      expect(deleteSessionById).toHaveBeenCalledWith(sessionId)
      expect(deleteSessionByToken).toHaveBeenCalledWith('prefixed-refresh')
      const setCookies = res.headers.getSetCookie()
      const authClear = setCookies.find((entry) => entry.startsWith('__Host-auth_token=;'))
      const sessionClear = setCookies.find((entry) => entry.startsWith('__Host-session_token=;'))
      expect(authClear).toContain('Secure')
      expect(authClear).toContain('Path=/')
      expect(sessionClear).toContain('Secure')
      expect(sessionClear).toContain('Path=/')
    } finally {
      if (prev === undefined) delete process.env.OM_SESSION_COOKIE_PREFIX
      else process.env.OM_SESSION_COOKIE_PREFIX = prev
    }
  })

  it('clears cookies without revoking an ambiguous token when duplicate session cookies are present', async () => {
    const res = await POST(new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie: 'auth_token=a; auth_token=b' },
    }))

    expect(res.status).toBe(303)
    expect(deleteSessionById).not.toHaveBeenCalled()
    expect(res.headers.get('set-cookie') ?? '').toContain('auth_token=;')
  })
})

describe('logout route — CSRF hardening (POST-only)', () => {
  it('does not expose a GET handler so a cross-origin embed cannot trigger logout', () => {
    expect((logoutRoute as Record<string, unknown>).GET).toBeUndefined()
  })

  it('does not require a valid access token, so an expired one cannot block revoking the refresh session', () => {
    expect(logoutRoute.metadata.POST).toEqual({ requireAuth: false })
  })

  it('declares only POST in route metadata', () => {
    expect(Object.keys(logoutRoute.metadata)).toEqual(['POST'])
  })

  it('documents the GET-following redirect status', () => {
    expect(logoutRoute.openApi.methods.POST?.responses).toEqual(expect.arrayContaining([expect.objectContaining({ status: 303 })]))
  })

  it('documents only POST in the OpenAPI spec', () => {
    expect(Object.keys(logoutRoute.openApi.methods)).toEqual(['POST'])
  })
})
