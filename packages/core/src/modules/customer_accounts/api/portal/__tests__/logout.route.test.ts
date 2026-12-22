/** @jest-environment node */

const mockGetCustomerAuth = jest.fn()
const mockFindByToken = jest.fn()
const mockRevokeSession = jest.fn()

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
    getCustomerAuthFromRequest: jest.fn((req: Request) => mockGetCustomerAuth(req)),
  }
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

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

describe('portal /api/customer_accounts/portal/logout — session revocation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetCustomerAuth.mockResolvedValue(null)
    mockFindByToken.mockResolvedValue(null)
    mockRevokeSession.mockResolvedValue(undefined)
  })

  it('AC-1: logout with only a bearer JWT revokes the session named by the JWT', async () => {
    mockGetCustomerAuth.mockResolvedValue({ sub: userId, sid: jwtSessionId, tenantId, orgId })

    const res = await POST(makeRequest({ authorization: 'Bearer some.customer.jwt' }))

    expect(res.status).toBe(200)
    expect(mockRevokeSession).toHaveBeenCalledWith(jwtSessionId)
  })

  it('AC-1: logout with only the customer_auth_token cookie revokes the session named by the JWT', async () => {
    mockGetCustomerAuth.mockResolvedValue({ sub: userId, sid: jwtSessionId, tenantId, orgId })

    const res = await POST(makeRequest({ cookie: 'customer_auth_token=some.customer.jwt' }))

    expect(res.status).toBe(200)
    expect(mockRevokeSession).toHaveBeenCalledWith(jwtSessionId)
  })

  it('AC-2: logout with the session cookie still revokes the cookie session', async () => {
    mockFindByToken.mockResolvedValue({ id: cookieSessionId })

    const res = await POST(makeRequest({ cookie: 'customer_session_token=raw-session-token' }))

    expect(res.status).toBe(200)
    expect(mockFindByToken).toHaveBeenCalledWith('raw-session-token')
    expect(mockRevokeSession).toHaveBeenCalledWith(cookieSessionId)
  })

  it('AC-2: logout without any credential still clears cookies and revokes nothing', async () => {
    const res = await POST(makeRequest({}))

    expect(res.status).toBe(200)
    expect(mockRevokeSession).not.toHaveBeenCalled()
    const setCookie = res.headers.get('set-cookie') || ''
    expect(setCookie).toContain('customer_auth_token=')
    expect(setCookie).toContain('customer_session_token=')
  })
})
