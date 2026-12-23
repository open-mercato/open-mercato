/** @jest-environment node */
import { POST } from '@open-mercato/core/modules/customer_accounts/api/magic-link/verify'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'

const mockVerifyEmailToken = jest.fn()
const mockResetFailedAttempts = jest.fn()
const mockUpdateLastLoginAt = jest.fn()
const mockGetEffectiveFeatures = jest.fn()
const mockCreateSession = jest.fn()
const mockEmitCustomerAccountsEvent = jest.fn()
const mockVerifyCustomerEmail = jest.fn()
const mockEmitCustomerEmailVerified = jest.fn()
const mockTransactionEm = { kind: 'tx' }

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'customerTokenService') return { verifyEmailToken: mockVerifyEmailToken }
    if (token === 'customerUserService') {
      return { resetFailedAttempts: mockResetFailedAttempts, updateLastLoginAt: mockUpdateLastLoginAt }
    }
    if (token === 'customerSessionService') return { createSession: mockCreateSession }
    if (token === 'customerRbacService') return { getEffectiveFeatures: mockGetEffectiveFeatures }
    if (token === 'em') return { transactional: async (work: (tx: unknown) => unknown) => work(mockTransactionEm) }
    return null
  }),
}

jest.mock('@open-mercato/core/modules/customer_accounts/lib/token-tenant', () => ({
  runWithCustomerTokenTenant: jest.fn(
    async (_token: string, _purpose: string, _operation: string, run: (container: unknown, tenantId?: string) => unknown) =>
      run(mockContainer, '11111111-1111-4111-8111-111111111111'),
  ),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/verifyCustomerEmail', () => ({
  verifyCustomerEmail: (...args: unknown[]) => mockVerifyCustomerEmail(...args),
  emitCustomerEmailVerified: (...args: unknown[]) => mockEmitCustomerEmailVerified(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn((...args: unknown[]) => mockEmitCustomerAccountsEvent(...args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const user = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'buyer@example.com',
  displayName: 'Buyer',
  tenantId,
  organizationId,
  emailVerifiedAt: null,
}

function makeRequest(): Request {
  return new Request('http://localhost/api/customer_accounts/magic-link/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'jest-agent' },
    body: JSON.stringify({ token: 'raw-magic-token' }),
  })
}

describe('POST /api/customer_accounts/magic-link/verify', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockVerifyEmailToken.mockResolvedValue({ userId: user.id, tenantId, organizationId })
    mockVerifyCustomerEmail.mockResolvedValue({ user, newlyVerified: true })
    mockGetEffectiveFeatures.mockResolvedValue(['portal.dashboard.view'])
    mockCreateSession.mockResolvedValue({ rawToken: 'session-token', jwt: 'jwt-token' })
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
    mockEmitCustomerEmailVerified.mockResolvedValue(undefined)
  })

  it('signs the customer in with the session body and both cookies', async () => {
    const res = await POST(makeRequest())

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      ok: true,
      user: { id: user.id, email: user.email, displayName: user.displayName, emailVerified: true },
      resolvedFeatures: ['portal.dashboard.view'],
    })

    const authCookie = res.cookies.get('customer_auth_token')
    expect(authCookie).toMatchObject({ value: 'jwt-token', httpOnly: true, path: '/', sameSite: 'lax', maxAge: 60 * 60 * 8 })
    const sessionCookie = res.cookies.get('customer_session_token')
    expect(sessionCookie).toMatchObject({ value: 'session-token', httpOnly: true, path: '/', sameSite: 'lax', maxAge: 60 * 60 * 24 * 30 })

    expect(mockGetEffectiveFeatures).toHaveBeenCalledWith(user.id, { tenantId, organizationId })
    expect(mockCreateSession).toHaveBeenCalledWith(user, ['portal.dashboard.view'], null, 'jest-agent')
    expect(mockEmitCustomerEmailVerified).toHaveBeenCalledWith(user)
    expect(mockResetFailedAttempts).toHaveBeenCalledWith(user)
    expect(mockUpdateLastLoginAt).toHaveBeenCalledWith(user)
    expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledWith('customer_accounts.login.success', {
      id: user.id,
      email: user.email,
      tenantId,
      organizationId,
    }, { tenantId, organizationId })
    expect(mockCreateSession.mock.invocationCallOrder[0]).toBeLessThan(mockEmitCustomerAccountsEvent.mock.invocationCallOrder[0])
  })

  it('still signs the customer in when the login.success emission fails', async () => {
    mockEmitCustomerAccountsEvent.mockRejectedValue(new Error('bus down'))

    const res = await POST(makeRequest())

    expect(res.status).toBe(200)
    expect(res.cookies.get('customer_auth_token')?.value).toBe('jwt-token')
  })

  it('answers 401 without minting a session when the account is missing or deactivated', async () => {
    mockVerifyCustomerEmail.mockResolvedValue(null)

    const res = await POST(makeRequest())

    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toEqual({ ok: false, error: 'Account not found or deactivated' })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(res.cookies.get('customer_auth_token')).toBeUndefined()
  })

  it('answers 400 when the token is invalid or expired', async () => {
    mockVerifyEmailToken.mockResolvedValue(null)

    const res = await POST(makeRequest())

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ ok: false, error: 'Invalid or expired token' })
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it.each(['deadline', 'transient_db'] as const)(
    'returns 503 without Retry-After or cookies when session issuance fails with %s',
    async (reason) => {
      mockCreateSession.mockRejectedValueOnce(new AdvisoryLockUnavailableError(reason, 'synthetic-lock-key'))

      const res = await POST(makeRequest())

      expect(res.status).toBe(503)
      expect(res.headers.get('retry-after')).toBeNull()
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('set-cookie')).toBeNull()
      await expect(res.json()).resolves.toEqual({
        ok: false,
        error: 'Sign-in is temporarily unavailable. Go to the sign-in page and start again in a moment.',
      })
      expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
    },
  )

  it.each([
    new AdvisoryLockUnavailableError('commit_unknown', 'synthetic-lock-key'),
    new Error('Unrelated session failure'),
  ])('propagates %s from session issuance', async (error) => {
    mockCreateSession.mockRejectedValueOnce(error)

    await expect(POST(makeRequest())).rejects.toBe(error)
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
  })
})
