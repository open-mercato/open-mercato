/** @jest-environment node */
import { POST } from '@open-mercato/core/modules/customer_accounts/api/magic-link/verify'
import type {
  CustomerSecondFactorGateDecision,
  CustomerSecondFactorGateInput,
} from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'

const mockEvaluate = jest.fn<Promise<CustomerSecondFactorGateDecision>, [CustomerSecondFactorGateInput]>()
const mockVerifyEmailToken = jest.fn()
const mockResetFailedAttempts = jest.fn()
const mockUpdateLastLoginAt = jest.fn()
const mockCreateSession = jest.fn()
const mockEmitCustomerAccountsEvent = jest.fn()
const mockVerifyCustomerEmail = jest.fn()
const mockReportError = jest.fn()
const mockFindOrganizationInTenant = jest.fn()
let mockGateMode: 'registered' | 'absent' = 'registered'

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

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'customerTokenService') return { verifyEmailToken: mockVerifyEmailToken }
    if (token === 'customerUserService') {
      return { resetFailedAttempts: mockResetFailedAttempts, updateLastLoginAt: mockUpdateLastLoginAt }
    }
    if (token === 'customerSessionService') return { createSession: mockCreateSession }
    if (token === 'customerRbacService') return { getEffectiveFeatures: jest.fn(async () => ['portal.dashboard.view']) }
    if (token === 'customerAuthSecondFactorGate') return mockGateMode === 'registered' ? { evaluate: mockEvaluate } : null
    if (token === 'em') return { transactional: async (work: (tx: unknown) => unknown) => work({ kind: 'tx' }) }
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
  emitCustomerEmailVerified: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/organizationLookup', () => ({
  findOrganizationInTenant: (...args: unknown[]) => mockFindOrganizationInTenant(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn((...args: unknown[]) => mockEmitCustomerAccountsEvent(...args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

function makeRequest(): Request {
  return new Request('http://localhost/api/customer_accounts/magic-link/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'raw-magic-token' }),
  })
}

const interceptBody = { ok: true, mfa_required: true, mfa_step: 'challenge', redirect: '/acme/portal/mfa/challenge' }

describe('POST /api/customer_accounts/magic-link/verify — second-factor gate', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGateMode = 'registered'
    mockVerifyEmailToken.mockResolvedValue({ userId: user.id, tenantId, organizationId })
    mockVerifyCustomerEmail.mockResolvedValue({ user, newlyVerified: false })
    mockCreateSession.mockResolvedValue({ rawToken: 'session-token', jwt: 'jwt-token' })
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
    mockFindOrganizationInTenant.mockResolvedValue({ slug: 'acme' })
  })

  it('mints the session when the gate passes', async () => {
    mockEvaluate.mockResolvedValue({ action: 'pass' })

    const res = await POST(makeRequest())

    expect(res.status).toBe(200)
    expect(mockEvaluate).toHaveBeenCalledWith(expect.objectContaining({
      user,
      tenantId,
      organizationId,
      flow: 'magic_link',
      orgSlug: 'acme',
    }))
    expect(mockUpdateLastLoginAt.mock.invocationCallOrder[0]).toBeLessThan(mockEvaluate.mock.invocationCallOrder[0])
    expect(mockCreateSession).toHaveBeenCalledTimes(1)
    expect(res.cookies.get('customer_auth_token')?.value).toBe('jwt-token')
  })

  it('returns the gate body without minting a session when the gate intercepts', async () => {
    mockEvaluate.mockResolvedValue({
      action: 'intercept',
      status: 200,
      body: interceptBody,
      cookies: [{ name: 'customer_mfa_pending', value: 'pending-jwt', maxAgeSeconds: 600, path: '/api/security/portal/mfa' }],
    })

    const res = await POST(makeRequest())

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual(interceptBody)
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent.mock.calls.map(([eventId]) => eventId)).not.toContain('customer_accounts.login.success')
    expect(res.cookies.get('customer_mfa_pending')).toMatchObject({ value: 'pending-jwt', httpOnly: true, maxAge: 600 })
    expect(res.cookies.get('customer_auth_token')).toMatchObject({ value: '', maxAge: 0 })
    expect(res.cookies.get('customer_session_token')).toMatchObject({ value: '', maxAge: 0 })
  })

  it('fails closed with 503 when the gate throws', async () => {
    mockEvaluate.mockRejectedValue(new Error('db down'))

    const res = await POST(makeRequest())

    expect(res.status).toBe(503)
    await expect(res.json()).resolves.toEqual({
      ok: false,
      error: 'Sign-in is temporarily unavailable. Please try again later.',
    })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })

  it('behaves exactly as before when no gate is registered', async () => {
    mockGateMode = 'absent'

    const res = await POST(makeRequest())

    expect(res.status).toBe(200)
    expect(mockEvaluate).not.toHaveBeenCalled()
    expect(mockCreateSession).toHaveBeenCalledTimes(1)
  })
})
