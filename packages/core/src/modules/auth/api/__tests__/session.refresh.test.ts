/** @jest-environment node */
import { GET, POST } from '@open-mercato/core/modules/auth/api/session/refresh'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'

const refreshFromSessionToken = jest.fn()
const signJwt = jest.fn(() => 'jwt-token')
const verifyJwt = jest.fn<Record<string, unknown> | null, [string]>(() => null)
const originalAppUrl = process.env.APP_URL

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? '',
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (_name: string) => ({
      refreshFromSessionToken: (...args: unknown[]) => refreshFromSessionToken(...args),
    }),
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/auth/jwt'),
  signJwt: (...args: unknown[]) => signJwt(...(args as [])),
  verifyJwt: (...args: unknown[]) => verifyJwt(...(args as [string])),
}))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: async () => ({ error: null }),
}))

describe('/api/auth/session/refresh', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    verifyJwt.mockReturnValue(null)
    process.env.APP_URL = 'https://demo.openmercato.com'
  })

  afterAll(() => {
    if (originalAppUrl === undefined) {
      delete process.env.APP_URL
      return
    }
    process.env.APP_URL = originalAppUrl
  })

  it('GET clears cookies and redirects to the allowlisted app origin when session cookie is missing', async () => {
    const response = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend'))

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe('https://demo.openmercato.com/login?redirect=%2Fbackend')
    const setCookie = response.headers.get('set-cookie') || ''
    expect(setCookie).toContain('auth_token=;')
    expect(setCookie).toContain('session_token=;')
  })

  it('keeps the session cookies and returns 503 when the stored email is unreadable', async () => {
    const email = encryptWithAesGcm('admin@example.test', Buffer.alloc(32, 7).toString('base64')).raw
    refreshFromSessionToken.mockResolvedValueOnce({ user: { email }, roles: ['admin'] })

    const response = await POST(new Request('https://demo.openmercato.com/api/auth/session/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'refresh-token' }),
    }))

    expect(response.status).toBe(503)
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(signJwt).not.toHaveBeenCalled()
    expect(await response.json()).toEqual({
      ok: false,
      error: 'Service temporarily unavailable. Please try again in a moment.',
    })
  })

  it('GET treats a session_token with a malformed %-escape as missing instead of 500ing', async () => {
    const response = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
      headers: { cookie: 'session_token=%E0%A4%A' },
    }))

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe('https://demo.openmercato.com/login?redirect=%2Fbackend')
    expect(refreshFromSessionToken).not.toHaveBeenCalled()
    const setCookie = response.headers.get('set-cookie') || ''
    expect(setCookie).toContain('auth_token=;')
    expect(setCookie).toContain('session_token=;')
  })

  it('GET falls back to a host-relative redirect when the request origin is not allowlisted', async () => {
    const response = await GET(new Request('https://develop.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend'))

    expect(response.status).toBe(307)
    // No absolute origin is emitted — the browser resolves the relative
    // Location against the real request URL, never a spoofed forwarded host.
    expect(response.headers.get('location')).toBe('/login?redirect=%2Fbackend')
  })

  it('GET does not honour a spoofed X-Forwarded-Host as the redirect origin', async () => {
    const response = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
      headers: { 'x-forwarded-host': 'attacker.example' },
    }))

    expect(response.status).toBe(307)
    const location = response.headers.get('location') || ''
    expect(location).not.toContain('attacker.example')
    expect(location).toBe('/login?redirect=%2Fbackend')
  })

  it('GET sanitizes a // open-redirect bypass before forwarding to /login', async () => {
    const response = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend%2F%2Fevil.com'))

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe('https://demo.openmercato.com/login?redirect=%2F')
  })

  it('GET redirects valid browser refreshes to the allowlisted app origin', async () => {
    refreshFromSessionToken.mockResolvedValue({
      user: {
        id: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        email: 'admin@acme.com',
      },
      roles: ['admin'],
    })

    const response = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
      headers: {
        cookie: 'session_token=refresh-token',
      },
    }))

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe('https://demo.openmercato.com/backend')
    expect(refreshFromSessionToken).toHaveBeenCalledWith('refresh-token')
  })

  it('GET mints scope claims as null, never the string "null", when the user has no tenant or organization', async () => {
    refreshFromSessionToken.mockResolvedValue({
      user: { id: 'user-1', tenantId: null, organizationId: null, email: 'admin@acme.com' },
      roles: ['admin'],
    })

    await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
      headers: { cookie: 'session_token=refresh-token' },
    }))

    expect(signJwt).toHaveBeenCalledTimes(1)
    expect(signJwt.mock.calls[0][0]).toMatchObject({ tenantId: null, orgId: null })
  })

  it('POST mints scope claims as null, never the string "null", when the user has no tenant or organization', async () => {
    refreshFromSessionToken.mockResolvedValue({
      user: { id: 'user-1', tenantId: null, organizationId: null, email: 'admin@acme.com' },
      roles: ['admin'],
    })

    await POST(new Request('http://localhost/api/auth/session/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'refresh-token' }),
    }))

    expect(signJwt).toHaveBeenCalledTimes(1)
    expect(signJwt.mock.calls[0][0]).toMatchObject({ tenantId: null, orgId: null })
  })

  it('keeps forwarding concrete tenant and organization ids as strings', async () => {
    refreshFromSessionToken.mockResolvedValue({
      user: { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', email: 'admin@acme.com' },
      roles: ['admin'],
      session: { id: 'session-1' },
    })

    await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
      headers: { cookie: 'session_token=refresh-token' },
    }))

    expect(signJwt.mock.calls[0][0]).toMatchObject({
      sub: 'user-1',
      sid: 'session-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      roles: ['admin'],
    })
  })

  it('clamps GET and POST JWT expiry, cookie Max-Age, and expiresIn to a shorter bounded session.expiresAt', async () => {
    const boundedExpiresAt = new Date(Date.now() + 120_000)
    refreshFromSessionToken.mockResolvedValue({
      user: { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', email: 'admin@acme.com' },
      roles: ['admin'],
      session: { id: 'session-1', expiresAt: boundedExpiresAt },
    })

    const getRes = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
      headers: { cookie: 'session_token=refresh-token' },
    }))
    expect(getRes.status).toBe(307)
    const getTtl = signJwt.mock.calls[0][2] as number
    expect(getTtl).toBeGreaterThan(0)
    expect(getTtl).toBeLessThanOrEqual(120)
    expect(getRes.headers.get('set-cookie') ?? '').toContain(`Max-Age=${getTtl}`)

    signJwt.mockClear()
    const postRes = await POST(new Request('http://localhost/api/auth/session/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'refresh-token' }),
    }))
    expect(postRes.status).toBe(200)
    const postBody = await postRes.json()
    const postTtl = signJwt.mock.calls[0][2] as number
    expect(postTtl).toBeGreaterThan(0)
    expect(postTtl).toBeLessThanOrEqual(120)
    expect(postBody.expiresIn).toBe(postTtl)
    expect(postRes.headers.get('set-cookie') ?? '').toContain(`Max-Age=${postTtl}`)
  })

  it('rejects GET and POST when session.expiresAt has already elapsed', async () => {
    refreshFromSessionToken.mockResolvedValue({
      user: { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', email: 'admin@acme.com' },
      roles: ['admin'],
      session: { id: 'session-1', expiresAt: new Date(Date.now() - 1000) },
    })

    const getRes = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
      headers: { cookie: 'session_token=refresh-token' },
    }))
    expect(getRes.status).toBe(307)
    expect(getRes.headers.get('location')).toBe('https://demo.openmercato.com/login?redirect=%2Fbackend')
    expect(signJwt).not.toHaveBeenCalled()

    const postRes = await POST(new Request('http://localhost/api/auth/session/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'refresh-token' }),
    }))
    expect(postRes.status).toBe(401)
    expect(signJwt).not.toHaveBeenCalled()
  })

  it('POST clears cookies when refresh token is invalid', async () => {
    refreshFromSessionToken.mockResolvedValue(null)

    const response = await POST(new Request('http://localhost/api/auth/session/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'stale-token' }),
    }))

    expect(response.status).toBe(401)
    const setCookie = response.headers.get('set-cookie') || ''
    expect(setCookie).toContain('auth_token=;')
    expect(setCookie).toContain('session_token=;')
  })

  describe('MFA-pending callers (#5212)', () => {
    const pendingPayload = { sub: 'user-1', mfa_pending: true, mfa_verified: false }

    it('GET refuses to mint a staff token when the browser still holds an MFA-pending auth cookie', async () => {
      verifyJwt.mockReturnValue(pendingPayload)
      refreshFromSessionToken.mockResolvedValue({
        user: { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', email: 'admin@acme.com' },
        roles: ['admin'],
      })

      const response = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
        headers: { cookie: 'session_token=refresh-token; auth_token=pending-token' },
      }))

      expect(response.status).toBe(307)
      expect(response.headers.get('location')).toBe('https://demo.openmercato.com/login?redirect=%2Fbackend')
      // The session must never be exchanged: the pending token is exactly the credential the
      // outstanding second factor is meant to withhold full access from.
      expect(refreshFromSessionToken).not.toHaveBeenCalled()
      expect(signJwt).not.toHaveBeenCalled()
      const setCookie = response.headers.get('set-cookie') || ''
      expect(setCookie).toContain('auth_token=;')
      expect(setCookie).toContain('session_token=;')
    })

    it('POST answers 401 and clears cookies when the caller presents an MFA-pending bearer token', async () => {
      verifyJwt.mockReturnValue(pendingPayload)
      refreshFromSessionToken.mockResolvedValue({
        user: { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', email: 'admin@acme.com' },
        roles: ['admin'],
      })

      const response = await POST(new Request('http://localhost/api/auth/session/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer pending-token' },
        body: JSON.stringify({ refreshToken: 'refresh-token' }),
      }))

      expect(response.status).toBe(401)
      expect(refreshFromSessionToken).not.toHaveBeenCalled()
      expect(signJwt).not.toHaveBeenCalled()
      const setCookie = response.headers.get('set-cookie') || ''
      expect(setCookie).toContain('auth_token=;')
      expect(setCookie).toContain('session_token=;')
    })

    it('keeps refreshing normally once the challenge is completed and the token is no longer pending', async () => {
      verifyJwt.mockReturnValue({ sub: 'user-1', mfa_pending: false, mfa_verified: true })
      refreshFromSessionToken.mockResolvedValue({
        user: { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', email: 'admin@acme.com' },
        roles: ['admin'],
      })

      const response = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
        headers: { cookie: 'session_token=refresh-token; auth_token=verified-token' },
      }))

      expect(response.headers.get('location')).toBe('https://demo.openmercato.com/backend')
      expect(refreshFromSessionToken).toHaveBeenCalledWith('refresh-token')
      expect(signJwt).toHaveBeenCalledTimes(1)
    })

    it('does not block the refresh when the auth cookie is unverifiable rather than pending', async () => {
      verifyJwt.mockImplementation(() => {
        throw new Error('malformed token')
      })
      refreshFromSessionToken.mockResolvedValue({
        user: { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', email: 'admin@acme.com' },
        roles: ['admin'],
      })

      const response = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
        headers: { cookie: 'session_token=refresh-token; auth_token=garbage' },
      }))

      expect(response.headers.get('location')).toBe('https://demo.openmercato.com/backend')
      expect(signJwt).toHaveBeenCalledTimes(1)
    })

    it('rejects refresh when duplicate session_token or auth_token cookies are sent', async () => {
      const dupSession = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
        headers: { cookie: 'session_token=attacker; session_token=victim' },
      }))
      expect(dupSession.headers.get('location')).toBe('https://demo.openmercato.com/login?redirect=%2Fbackend')
      expect(refreshFromSessionToken).not.toHaveBeenCalled()

      const dupAuth = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
        headers: { cookie: 'session_token=refresh-token; auth_token=a; auth_token=b' },
      }))
      expect(dupAuth.headers.get('location')).toBe('https://demo.openmercato.com/login?redirect=%2Fbackend')
      expect(refreshFromSessionToken).not.toHaveBeenCalled()
    })

    it('reads __Host-session_token and sets __Host-auth_token with Secure when OM_SESSION_COOKIE_PREFIX=__Host-', async () => {
      const prev = process.env.OM_SESSION_COOKIE_PREFIX
      process.env.OM_SESSION_COOKIE_PREFIX = '__Host-'
      refreshFromSessionToken.mockResolvedValue({
        user: { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', email: 'admin@acme.com' },
        roles: ['admin'],
      })
      try {
        const response = await GET(new Request('https://demo.openmercato.com/api/auth/session/refresh?redirect=%2Fbackend', {
          headers: { cookie: 'session_token=tossed; __Host-session_token=legit-refresh' },
        }))
        expect(response.headers.get('location')).toBe('https://demo.openmercato.com/backend')
        expect(refreshFromSessionToken).toHaveBeenCalledWith('legit-refresh')
        const authCookie = response.headers.getSetCookie().find((entry) => entry.startsWith('__Host-auth_token='))
        expect(authCookie).toContain('Secure')
        expect(authCookie).toContain('Path=/')
      } finally {
        if (prev === undefined) delete process.env.OM_SESSION_COOKIE_PREFIX
        else process.env.OM_SESSION_COOKIE_PREFIX = prev
      }
    })
  })
})
