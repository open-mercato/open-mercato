/** @jest-environment node */
import type { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import {
  issueCustomerSessionResponse,
  type CustomerSessionIssuanceServices,
} from '@open-mercato/core/modules/customer_accounts/lib/sessionIssuance'

const mockEmitCustomerAccountsEvent = jest.fn()

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn((...args: unknown[]) => mockEmitCustomerAccountsEvent(...args)),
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
})
