/** @jest-environment node */
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import type { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import {
  issueCustomerSessionResponse,
  type CustomerSessionIssuanceServices,
} from '@open-mercato/core/modules/customer_accounts/lib/sessionIssuance'
import {
  CustomerSessionRejectedError,
  captureCustomerPasswordSessionProof,
} from '@open-mercato/core/modules/customer_accounts/lib/sessionEligibility'

const mockEmitCustomerAccountsEvent = jest.fn()
const mockResolveTranslations = jest.fn()

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn((...args: unknown[]) => mockEmitCustomerAccountsEvent(...args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => mockResolveTranslations()),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'

const user = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'buyer@example.com',
  displayName: 'Buyer',
  tenantId,
  organizationId,
  emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
} as unknown as CustomerUser

const mockCreateSession = jest.fn()
const mockGetEffectiveFeatures = jest.fn()

function services(): CustomerSessionIssuanceServices {
  return {
    customerSessionService: { createSession: mockCreateSession },
    customerRbacService: { getEffectiveFeatures: mockGetEffectiveFeatures },
  } as unknown as CustomerSessionIssuanceServices
}

function makeRequest(): Request {
  return new Request('http://localhost/api/customer_accounts/login', {
    method: 'POST',
    headers: { 'user-agent': 'jest-agent' },
  })
}

describe('issueCustomerSessionResponse', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetEffectiveFeatures.mockResolvedValue(['portal.dashboard.view'])
    mockCreateSession.mockResolvedValue({ rawToken: 'session-token', jwt: 'jwt-token', session: { id: 'session-1' } })
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
    mockResolveTranslations.mockReturnValue({
      translate: (_key: string, fallback: string) => fallback,
    })
  })

  it('resolves features, creates the session, emits login.success and sets both cookies', async () => {
    const res = await issueCustomerSessionResponse({ request: makeRequest(), user, tenantId, services: services() })

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      ok: true,
      user: { id: user.id, email: user.email, displayName: user.displayName, emailVerified: true },
      resolvedFeatures: ['portal.dashboard.view'],
    })
    expect(mockGetEffectiveFeatures).toHaveBeenCalledWith(user.id, { tenantId, organizationId })
    expect(mockCreateSession).toHaveBeenCalledWith(user, ['portal.dashboard.view'], null, 'jest-agent')
    expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledWith('customer_accounts.login.success', {
      id: user.id,
      email: user.email,
      tenantId,
      organizationId,
    }, { tenantId, organizationId })
    expect(res.cookies.get('customer_auth_token')).toMatchObject({
      value: 'jwt-token', httpOnly: true, path: '/', sameSite: 'lax', maxAge: 60 * 60 * 8,
    })
    expect(res.cookies.get('customer_session_token')).toMatchObject({
      value: 'session-token', httpOnly: true, path: '/', sameSite: 'lax', maxAge: 60 * 60 * 24 * 30,
    })
  })

  it('resolves services from a container when none are passed', async () => {
    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'customerSessionService') return { createSession: mockCreateSession }
        if (token === 'customerRbacService') return { getEffectiveFeatures: mockGetEffectiveFeatures }
        return null
      }),
    }

    const res = await issueCustomerSessionResponse({ request: makeRequest(), user, tenantId, container })

    expect(res.status).toBe(200)
    expect(container.resolve).toHaveBeenCalledWith('customerSessionService')
    expect(container.resolve).toHaveBeenCalledWith('customerRbacService')
  })

  it('derives emailVerified from the user unless overridden', async () => {
    const unverified = { ...user, emailVerifiedAt: null } as unknown as CustomerUser

    const derived = await issueCustomerSessionResponse({ request: makeRequest(), user: unverified, tenantId, services: services() })
    await expect(derived.json()).resolves.toMatchObject({ user: { emailVerified: false } })

    const forced = await issueCustomerSessionResponse({
      request: makeRequest(), user: unverified, tenantId, services: services(), emailVerified: true,
    })
    await expect(forced.json()).resolves.toMatchObject({ user: { emailVerified: true } })
  })

  it('honours a custom status, skips login.success when disabled and runs the session hook before responding', async () => {
    const onSessionCreated = jest.fn(async () => undefined)

    const res = await issueCustomerSessionResponse({
      request: makeRequest(),
      user,
      tenantId,
      services: services(),
      status: 201,
      emitLoginSuccess: false,
      onSessionCreated,
    })

    expect(res.status).toBe(201)
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
    expect(onSessionCreated).toHaveBeenCalledWith({
      rawToken: 'session-token',
      jwt: 'jwt-token',
      session: { id: 'session-1' },
      resolvedFeatures: ['portal.dashboard.view'],
    })
    expect(mockCreateSession.mock.invocationCallOrder[0]).toBeLessThan(onSessionCreated.mock.invocationCallOrder[0])
  })

  it('merges extra body fields into the response', async () => {
    const res = await issueCustomerSessionResponse({
      request: makeRequest(),
      user,
      tenantId,
      services: services(),
      extraBody: { redirect: '/acme/portal/dashboard' },
    })

    await expect(res.json()).resolves.toMatchObject({ ok: true, redirect: '/acme/portal/dashboard' })
  })

  it('reports a failed login.success emission without failing the response', async () => {
    const failure = new Error('bus down')
    mockEmitCustomerAccountsEvent.mockRejectedValue(failure)
    const onEventError = jest.fn()

    const res = await issueCustomerSessionResponse({
      request: makeRequest(), user, tenantId, services: services(), onEventError,
    })

    expect(res.status).toBe(200)
    expect(onEventError).toHaveBeenCalledWith(failure)
  })

  it('swallows a failed login.success emission when no error callback is given', async () => {
    mockEmitCustomerAccountsEvent.mockRejectedValue(new Error('bus down'))

    const res = await issueCustomerSessionResponse({ request: makeRequest(), user, tenantId, services: services() })

    expect(res.status).toBe(200)
  })

  it.each(['deadline', 'transient_db'] as const)(
    'returns 503 with Retry-After for %s when sessionUnavailableRetry is same-request',
    async (reason) => {
      mockCreateSession.mockRejectedValueOnce(new AdvisoryLockUnavailableError(reason, 'synthetic-lock-key'))
      const onSessionCreated = jest.fn(async () => undefined)
      const onSessionUnavailable = jest.fn(async () => undefined)
      const translate = jest.fn((key: string) => `translated:${key}`)
      mockResolveTranslations.mockReturnValue({ translate })

      const res = await issueCustomerSessionResponse({
        request: makeRequest(),
        user,
        tenantId,
        services: services(),
        sessionUnavailableRetry: 'same-request',
        onSessionCreated,
        onSessionUnavailable,
      })

      expect(res.status).toBe(503)
      expect(res.headers.get('retry-after')).toBe('1')
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('set-cookie')).toBeNull()
      await expect(res.json()).resolves.toEqual({ ok: false, error: 'translated:customer_accounts.errors.secondFactorUnavailable' })
      expect(onSessionCreated).not.toHaveBeenCalled()
      expect(onSessionUnavailable).toHaveBeenCalledTimes(1)
      expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
    },
  )

  it.each(['deadline', 'transient_db'] as const)(
    'returns 503 without Retry-After for %s when sessionUnavailableRetry is fresh-sign-in',
    async (reason) => {
      mockCreateSession.mockRejectedValueOnce(new AdvisoryLockUnavailableError(reason, 'synthetic-lock-key'))
      const onSessionUnavailable = jest.fn(async () => undefined)
      const translate = jest.fn((key: string) => `translated:${key}`)
      mockResolveTranslations.mockReturnValue({ translate })

      const res = await issueCustomerSessionResponse({
        request: makeRequest(),
        user,
        tenantId,
        services: services(),
        sessionUnavailableRetry: 'fresh-sign-in',
        onSessionUnavailable,
      })

      expect(res.status).toBe(503)
      expect(res.headers.get('retry-after')).toBeNull()
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('set-cookie')).toBeNull()
      await expect(res.json()).resolves.toEqual({ ok: false, error: 'translated:customer_accounts.errors.busy' })
      expect(onSessionUnavailable).toHaveBeenCalledTimes(1)
      expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
    },
  )

  it.each([
    new AdvisoryLockUnavailableError('commit_unknown', 'synthetic-lock-key'),
    new Error('Unrelated session failure'),
  ])('propagates %s without calling onSessionUnavailable', async (error) => {
    mockCreateSession.mockRejectedValueOnce(error)
    const onSessionUnavailable = jest.fn(async () => undefined)

    await expect(issueCustomerSessionResponse({
      request: makeRequest(),
      user,
      tenantId,
      services: services(),
      sessionUnavailableRetry: 'same-request',
      onSessionUnavailable,
    })).rejects.toBe(error)
    expect(onSessionUnavailable).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
  })

  it('propagates AdvisoryLockUnavailableError when sessionUnavailableRetry is omitted', async () => {
    const error = new AdvisoryLockUnavailableError('deadline', 'synthetic-lock-key')
    mockCreateSession.mockRejectedValueOnce(error)

    await expect(issueCustomerSessionResponse({
      request: makeRequest(),
      user,
      tenantId,
      services: services(),
    })).rejects.toBe(error)
  })

  it('sets __Host- prefixed Secure cookies when OM_SESSION_COOKIE_PREFIX=__Host-', async () => {
    const prev = process.env.OM_SESSION_COOKIE_PREFIX
    process.env.OM_SESSION_COOKIE_PREFIX = '__Host-'
    try {
      const response = await issueCustomerSessionResponse({
        request: makeRequest(),
        user,
        tenantId,
        services: services(),
      })
      const setCookies = response.headers.getSetCookie()
      const authCookie = setCookies.find((entry) => entry.startsWith('__Host-customer_auth_token='))
      const sessionCookie = setCookies.find((entry) => entry.startsWith('__Host-customer_session_token='))
      expect(authCookie).toContain('Secure')
      expect(authCookie).toContain('Path=/')
      expect(sessionCookie).toContain('Secure')
      expect(sessionCookie).toContain('Path=/')
    } finally {
      if (prev === undefined) delete process.env.OM_SESSION_COOKIE_PREFIX
      else process.env.OM_SESSION_COOKIE_PREFIX = prev
    }
  })

  it('forwards sessionProof to createSession when provided', async () => {
    const sessionProof = captureCustomerPasswordSessionProof({
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: new Date('2026-01-01T00:00:00.000Z'),
    })

    const res = await issueCustomerSessionResponse({
      request: makeRequest(),
      user,
      tenantId,
      services: services(),
      sessionProof,
    })

    expect(res.status).toBe(200)
    expect(mockCreateSession).toHaveBeenCalledWith(user, ['portal.dashboard.view'], null, 'jest-agent', sessionProof)
  })

  it('propagates CustomerSessionRejectedError without running hooks or emitting login.success', async () => {
    const error = new CustomerSessionRejectedError()
    mockCreateSession.mockRejectedValueOnce(error)
    const onSessionCreated = jest.fn(async () => undefined)
    const onSessionUnavailable = jest.fn(async () => undefined)

    await expect(issueCustomerSessionResponse({
      request: makeRequest(),
      user,
      tenantId,
      services: services(),
      sessionUnavailableRetry: 'same-request',
      sessionProof: captureCustomerPasswordSessionProof({ passwordHash: 'hash', sessionsRevokedAt: null }),
      onSessionCreated,
      onSessionUnavailable,
    })).rejects.toBe(error)

    expect(onSessionCreated).not.toHaveBeenCalled()
    expect(onSessionUnavailable).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
  })
})
