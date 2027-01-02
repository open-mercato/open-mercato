/** @jest-environment node */

const mockResolveCustomerAuthDetailed = jest.fn()
const mockFindByToken = jest.fn()
const mockRevokeSession = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockReportError = jest.fn()

const customerSessionService = {
  findByToken: mockFindByToken,
  revokeSession: mockRevokeSession,
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'customerSessionService') return customerSessionService
    return null
  }),
}

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/customer_accounts/lib/customerAuth')
  return {
    ...actual,
    resolveCustomerAuthFromRequestDetailed: jest.fn((req: Request) => mockResolveCustomerAuthDetailed(req)),
  }
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(() => mockCreateRequestContainer()),
}))

import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { POST } from '@open-mercato/core/modules/customer_accounts/api/portal/logout'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '33333333-3333-4333-8333-333333333333'
const userId = '22222222-2222-4222-8222-222222222222'
const jwtSessionId = '44444444-4444-4444-8444-444444444444'
const cookieSessionId = '55555555-5555-4555-8555-555555555555'

function makeRequest(headers: Record<string, string>) {
  return new Request('http://localhost/api/customer_accounts/portal/logout', {
    method: 'POST',
    headers,
  })
}

function readSetCookieHeaders(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] }
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie()
  }
  const combined = res.headers.get('set-cookie')
  return combined ? [combined] : []
}

function expectClearedPortalCookies(res: Response) {
  const cookies = readSetCookieHeaders(res)
  const authCookie = cookies.find((header) => header.startsWith('customer_auth_token='))
  const sessionCookie = cookies.find((header) => header.startsWith('customer_session_token='))
  expect(authCookie).toBeDefined()
  expect(sessionCookie).toBeDefined()
  expect(authCookie).toMatch(/^customer_auth_token=;/)
  expect(sessionCookie).toMatch(/^customer_session_token=;/)
  expect(authCookie?.toLowerCase()).toContain('max-age=0')
  expect(sessionCookie?.toLowerCase()).toContain('max-age=0')
}

function authenticated(sid: string) {
  return {
    auth: { sub: userId, sid, tenantId, orgId },
    status: 'authenticated' as const,
  }
}

describe('portal /api/customer_accounts/portal/logout — session revocation', () => {
  let unregisterReporter: (() => void) | null = null

  beforeEach(() => {
    jest.clearAllMocks()
    mockCreateRequestContainer.mockResolvedValue(mockContainer)
    mockResolveCustomerAuthDetailed.mockResolvedValue({ auth: null, status: 'unauthenticated' })
    mockFindByToken.mockResolvedValue(null)
    mockRevokeSession.mockResolvedValue(undefined)
    unregisterReporter = registerTelemetryErrorReporter(mockReportError)
  })

  afterEach(() => {
    unregisterReporter?.()
    unregisterReporter = null
  })

  it('AC-1: logout with only a bearer JWT revokes the session named by the JWT', async () => {
    mockResolveCustomerAuthDetailed.mockResolvedValue(authenticated(jwtSessionId))

    const res = await POST(makeRequest({ authorization: 'Bearer some.customer.jwt' }))

    expect(res.status).toBe(200)
    expect(mockRevokeSession).toHaveBeenCalledWith(jwtSessionId)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('AC-1: logout with only the customer_auth_token cookie revokes the session named by the JWT', async () => {
    mockResolveCustomerAuthDetailed.mockResolvedValue(authenticated(jwtSessionId))

    const res = await POST(makeRequest({ cookie: 'customer_auth_token=some.customer.jwt' }))

    expect(res.status).toBe(200)
    expect(mockRevokeSession).toHaveBeenCalledWith(jwtSessionId)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('AC-2: logout with the session cookie still revokes the cookie session', async () => {
    mockFindByToken.mockResolvedValue({ id: cookieSessionId })

    const res = await POST(makeRequest({ cookie: 'customer_session_token=raw-session-token' }))

    expect(res.status).toBe(200)
    expect(mockFindByToken).toHaveBeenCalledWith('raw-session-token')
    expect(mockRevokeSession).toHaveBeenCalledWith(cookieSessionId)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('AC-2: logout without any credential still clears cookies and revokes nothing', async () => {
    const res = await POST(makeRequest({}))

    expect(res.status).toBe(200)
    expect(mockRevokeSession).not.toHaveBeenCalled()
    expectClearedPortalCookies(res)
  })

  it('revokes both sessions when the session cookie and JWT point to different sessions', async () => {
    mockFindByToken.mockResolvedValue({ id: cookieSessionId })
    mockResolveCustomerAuthDetailed.mockResolvedValue(authenticated(jwtSessionId))

    const res = await POST(
      makeRequest({
        cookie: 'customer_session_token=raw-session-token; customer_auth_token=some.customer.jwt',
      }),
    )

    expect(res.status).toBe(200)
    expect(mockFindByToken).toHaveBeenCalledWith('raw-session-token')
    expect(mockRevokeSession).toHaveBeenCalledTimes(2)
    expect(mockRevokeSession).toHaveBeenNthCalledWith(1, cookieSessionId)
    expect(mockRevokeSession).toHaveBeenNthCalledWith(2, jwtSessionId)
    expect(mockReportError).not.toHaveBeenCalled()
    expectClearedPortalCookies(res)
  })

  it('does not revoke twice when the session cookie and JWT point to the same session', async () => {
    mockFindByToken.mockResolvedValue({ id: cookieSessionId })
    mockResolveCustomerAuthDetailed.mockResolvedValue(authenticated(cookieSessionId))

    const res = await POST(
      makeRequest({
        cookie: 'customer_session_token=raw-session-token; customer_auth_token=some.customer.jwt',
      }),
    )

    expect(res.status).toBe(200)
    expect(mockRevokeSession).toHaveBeenCalledTimes(1)
    expect(mockRevokeSession).toHaveBeenCalledWith(cookieSessionId)
    expect(mockReportError).not.toHaveBeenCalled()
    expectClearedPortalCookies(res)
  })

  it('still revokes the JWT session when cookie-path findByToken throws', async () => {
    const cookieFailure = new Error('transient lookup error')
    mockFindByToken.mockRejectedValue(cookieFailure)
    mockResolveCustomerAuthDetailed.mockResolvedValue(authenticated(jwtSessionId))

    const res = await POST(
      makeRequest({
        cookie: 'customer_session_token=raw-session-token',
        authorization: 'Bearer some.customer.jwt',
      }),
    )

    expect(res.status).toBe(200)
    expect(mockFindByToken).toHaveBeenCalledWith('raw-session-token')
    expect(mockRevokeSession).toHaveBeenCalledTimes(1)
    expect(mockRevokeSession).toHaveBeenCalledWith(jwtSessionId)
    expect(mockReportError).toHaveBeenCalledWith(cookieFailure, {
      module: 'customer_accounts',
      code: 'customer_accounts.portal_logout_cookie_revoke_failed',
    })
    expectClearedPortalCookies(res)
  })

  it('still revokes the JWT session when cookie-path revokeSession throws', async () => {
    const revokeFailure = new Error('cookie revoke failure')
    mockFindByToken.mockResolvedValue({ id: cookieSessionId })
    mockRevokeSession
      .mockRejectedValueOnce(revokeFailure)
      .mockResolvedValueOnce(undefined)
    mockResolveCustomerAuthDetailed.mockResolvedValue(authenticated(jwtSessionId))

    const res = await POST(
      makeRequest({
        cookie: 'customer_session_token=raw-session-token',
        authorization: 'Bearer some.customer.jwt',
      }),
    )

    expect(res.status).toBe(200)
    expect(mockRevokeSession).toHaveBeenCalledTimes(2)
    expect(mockRevokeSession).toHaveBeenNthCalledWith(1, cookieSessionId)
    expect(mockRevokeSession).toHaveBeenNthCalledWith(2, jwtSessionId)
    expect(mockReportError).toHaveBeenCalledWith(revokeFailure, {
      module: 'customer_accounts',
      code: 'customer_accounts.portal_logout_cookie_revoke_failed',
    })
    expectClearedPortalCookies(res)
  })

  it('still revokes the same session via JWT when cookie-path revokeSession throws', async () => {
    const revokeFailure = new Error('transient same-session revoke failure')
    mockFindByToken.mockResolvedValue({ id: cookieSessionId })
    mockRevokeSession
      .mockRejectedValueOnce(revokeFailure)
      .mockResolvedValueOnce(undefined)
    mockResolveCustomerAuthDetailed.mockResolvedValue(authenticated(cookieSessionId))

    const res = await POST(
      makeRequest({
        cookie: 'customer_session_token=raw-session-token',
        authorization: 'Bearer some.customer.jwt',
      }),
    )

    expect(res.status).toBe(200)
    expect(mockRevokeSession).toHaveBeenCalledTimes(2)
    expect(mockRevokeSession).toHaveBeenNthCalledWith(1, cookieSessionId)
    expect(mockRevokeSession).toHaveBeenNthCalledWith(2, cookieSessionId)
    expect(mockReportError).toHaveBeenCalledWith(revokeFailure, {
      module: 'customer_accounts',
      code: 'customer_accounts.portal_logout_cookie_revoke_failed',
    })
    expectClearedPortalCookies(res)
  })

  it('still revokes the JWT session when telemetry reporting throws during cookie-path failure', async () => {
    const cookieFailure = new Error('cookie lookup failed')
    mockFindByToken.mockRejectedValue(cookieFailure)
    mockReportError.mockImplementationOnce(() => {
      throw new Error('telemetry sink failure')
    })
    mockResolveCustomerAuthDetailed.mockResolvedValue(authenticated(jwtSessionId))

    const res = await POST(
      makeRequest({
        cookie: 'customer_session_token=raw-session-token',
        authorization: 'Bearer some.customer.jwt',
      }),
    )

    expect(res.status).toBe(200)
    expect(mockRevokeSession).toHaveBeenCalledTimes(1)
    expect(mockRevokeSession).toHaveBeenCalledWith(jwtSessionId)
    expectClearedPortalCookies(res)
  })

  it('still clears cookies and reports telemetry when JWT-path revokeSession throws', async () => {
    const jwtRevokeFailure = new Error('jwt revoke failure')
    mockFindByToken.mockResolvedValue({ id: cookieSessionId })
    mockResolveCustomerAuthDetailed.mockResolvedValue(authenticated(jwtSessionId))
    mockRevokeSession
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(jwtRevokeFailure)

    const res = await POST(
      makeRequest({
        cookie: 'customer_session_token=raw-session-token',
        authorization: 'Bearer some.customer.jwt',
      }),
    )

    expect(res.status).toBe(200)
    expect(mockRevokeSession).toHaveBeenCalledTimes(2)
    expect(mockRevokeSession).toHaveBeenNthCalledWith(1, cookieSessionId)
    expect(mockRevokeSession).toHaveBeenNthCalledWith(2, jwtSessionId)
    expect(mockReportError).toHaveBeenCalledWith(jwtRevokeFailure, {
      module: 'customer_accounts',
      code: 'customer_accounts.portal_logout_jwt_revoke_failed',
    })
    expectClearedPortalCookies(res)
  })

  it('still clears cookies and reports telemetry when JWT auth resolution returns error status', async () => {
    mockFindByToken.mockResolvedValue({ id: cookieSessionId })
    mockResolveCustomerAuthDetailed.mockResolvedValue({ auth: null, status: 'error' })

    const res = await POST(
      makeRequest({
        cookie: 'customer_session_token=raw-session-token',
        authorization: 'Bearer some.customer.jwt',
      }),
    )

    expect(res.status).toBe(200)
    expect(mockRevokeSession).toHaveBeenCalledTimes(1)
    expect(mockRevokeSession).toHaveBeenCalledWith(cookieSessionId)
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customer_accounts',
      code: 'customer_accounts.portal_logout_jwt_revoke_failed',
    })
    expectClearedPortalCookies(res)
  })

  it('still clears cookies and reports telemetry when container resolution throws', async () => {
    const containerFailure = new Error('container init failed')
    mockCreateRequestContainer.mockRejectedValue(containerFailure)

    const res = await POST(
      makeRequest({
        cookie: 'customer_session_token=raw-session-token',
        authorization: 'Bearer some.customer.jwt',
      }),
    )

    expect(res.status).toBe(200)
    expect(mockRevokeSession).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledWith(containerFailure, {
      module: 'customer_accounts',
      code: 'customer_accounts.portal_logout_container_failed',
    })
    expectClearedPortalCookies(res)
  })
})
