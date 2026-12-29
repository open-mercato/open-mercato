/** @jest-environment node */
import { POST } from '@open-mercato/core/modules/customer_accounts/api/login'
import type {
  CustomerSecondFactorGateDecision,
  CustomerSecondFactorGateInput,
} from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'

const mockEvaluate = jest.fn<Promise<CustomerSecondFactorGateDecision>, [CustomerSecondFactorGateInput]>()
const mockCreateSession = jest.fn()
const mockEmitCustomerAccountsEvent = jest.fn()
const mockReportError = jest.fn()
const mockFindOrganizationInTenant = jest.fn()
const mockResetFailedAttemptsUnlessLocked = jest.fn()
const mockUpdateLastLoginAt = jest.fn()
const mockRehashPasswordIfNeeded = jest.fn()
const mockResetAuthRateLimit = jest.fn()
let mockGateMode: 'registered' | 'absent' | 'broken' = 'registered'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const user = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'buyer@example.com',
  displayName: 'Buyer',
  tenantId,
  organizationId,
  isActive: true,
  passwordHash: 'hash',
  emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
}

const mockCustomerUserService = {
  findByEmail: jest.fn(async () => user),
  verifyPassword: jest.fn(async () => true),
  checkLockout: jest.fn(() => false),
  incrementFailedAttempts: jest.fn(),
  resetFailedAttemptsUnlessLocked: mockResetFailedAttemptsUnlessLocked,
  updateLastLoginAt: mockUpdateLastLoginAt,
  rehashPasswordIfNeeded: mockRehashPasswordIfNeeded,
}

const mockContainer = {
  dispose: jest.fn(async () => undefined),
  resolve: jest.fn((token: string) => {
    if (token === 'customerUserService') return mockCustomerUserService
    if (token === 'customerSessionService') return { createSession: mockCreateSession }
    if (token === 'customerRbacService') return { getEffectiveFeatures: jest.fn(async () => ['portal.dashboard.view']) }
    if (token === 'customerAuthSecondFactorGate') {
      if (mockGateMode === 'broken') throw new Error('gate construction failed')
      return mockGateMode === 'registered' ? { evaluate: mockEvaluate } : null
    }
    if (token === 'em') return {}
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  runWithDatabaseExecutionContext: (_context: unknown, callback: () => unknown) => callback(),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/tenantEligibility', () => ({
  isCustomerTenantActive: jest.fn(async () => true),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  rateLimitErrorSchema: {},
  getClientIp: jest.fn(() => '127.0.0.1'),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/rateLimiter', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: 'compound-key' })),
  resetAuthRateLimit: (...args: unknown[]) => mockResetAuthRateLimit(...args),
  customerLoginRateLimitConfig: {},
  customerLoginIpRateLimitConfig: {},
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext', () => ({
  resolveTenantContext: jest.fn(async () => ({ tenantId })),
  TenantResolutionError: class TenantResolutionError extends Error {},
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/organizationLookup', () => ({
  findOrganizationInTenant: (...args: unknown[]) => mockFindOrganizationInTenant(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn((...args: unknown[]) => mockEmitCustomerAccountsEvent(...args)),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

function makeRequest(): Request {
  return new Request('http://localhost/api/customer_accounts/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: user.email, password: 'Secret123!', tenantId }),
  })
}

const interceptBody = { ok: true, mfa_required: true, mfa_step: 'challenge', redirect: '/acme/portal/mfa/challenge' }

const interceptDecision: CustomerSecondFactorGateDecision = {
  action: 'intercept',
  status: 200,
  body: interceptBody,
  cookies: [{ name: 'customer_mfa_pending', value: 'pending-jwt', maxAgeSeconds: 600, path: '/api/security/portal/mfa' }],
}

describe('POST /api/customer_accounts/login — second-factor gate', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockUpdateLastLoginAt.mockReset()
    mockGateMode = 'registered'
    mockResetFailedAttemptsUnlessLocked.mockResolvedValue(true)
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
      flow: 'password',
      orgSlug: 'acme',
      request: expect.any(Request),
    }))
    expect(mockCreateSession).toHaveBeenCalledTimes(1)
    expect(res.cookies.get('customer_auth_token')?.value).toBe('jwt-token')
    expect(mockCreateSession.mock.invocationCallOrder[0]).toBeLessThan(mockUpdateLastLoginAt.mock.invocationCallOrder[0])
    expect(mockCreateSession.mock.invocationCallOrder[0]).toBeLessThan(mockResetAuthRateLimit.mock.invocationCallOrder[0])
    expect(mockRehashPasswordIfNeeded).toHaveBeenCalledWith(user, 'Secret123!')
  })

  it('returns the gate body without minting a session when the gate intercepts', async () => {
    mockEvaluate.mockResolvedValue(interceptDecision)

    const res = await POST(makeRequest())

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual(interceptBody)
    expect(mockCreateSession).not.toHaveBeenCalled()
<<<<<<< HEAD
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalledWith('customer_accounts.login.success', expect.anything())
=======
    expect(mockUpdateLastLoginAt).toHaveBeenCalledWith(user)
    expect(mockRehashPasswordIfNeeded).toHaveBeenCalledWith(user, 'Secret123!')
    expect(mockResetAuthRateLimit).toHaveBeenCalledTimes(1)
    expect(mockEmitCustomerAccountsEvent.mock.calls.map(([eventId]) => eventId)).not.toContain('customer_accounts.login.success')
>>>>>>> 1fd1fd7464 (fix(customer_accounts): re-verify password session proof under row lock on portal login (#14644) (#14712))
    expect(res.cookies.get('customer_mfa_pending')).toMatchObject({
      value: 'pending-jwt',
      httpOnly: true,
      path: '/api/security/portal/mfa',
      maxAge: 600,
    })
    expect(res.cookies.get('customer_auth_token')).toMatchObject({ value: '', maxAge: 0 })
    expect(res.cookies.get('customer_session_token')).toMatchObject({ value: '', maxAge: 0 })
  })

  it('fails closed with 503 when the gate throws', async () => {
    mockEvaluate.mockRejectedValue(new Error('db down'))
    mockUpdateLastLoginAt.mockRejectedValueOnce(new Error('db down'))

    const res = await POST(makeRequest())

    expect(res.status).toBe(503)
    await expect(res.json()).resolves.toEqual({
      ok: false,
      error: 'Sign-in is temporarily unavailable. Please try again later.',
    })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockUpdateLastLoginAt).not.toHaveBeenCalled()
    expect(mockRehashPasswordIfNeeded).not.toHaveBeenCalled()
    expect(mockResetAuthRateLimit).not.toHaveBeenCalled()
    expect(res.cookies.get('customer_auth_token')).toBeUndefined()
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      module: 'customer_accounts',
      code: 'customer_accounts.second_factor_gate_failed',
    }))
  })

  it('fails closed with 503 when the registered gate cannot be constructed', async () => {
    mockGateMode = 'broken'

    const res = await POST(makeRequest())

    expect(res.status).toBe(503)
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockEvaluate).not.toHaveBeenCalled()
    expect(mockUpdateLastLoginAt).not.toHaveBeenCalled()
    expect(mockRehashPasswordIfNeeded).not.toHaveBeenCalled()
    expect(mockResetAuthRateLimit).not.toHaveBeenCalled()
  })

  it('behaves exactly as before when no gate is registered', async () => {
    mockGateMode = 'absent'

    const res = await POST(makeRequest())

    expect(res.status).toBe(200)
    expect(mockEvaluate).not.toHaveBeenCalled()
    expect(mockFindOrganizationInTenant).not.toHaveBeenCalled()
    expect(mockCreateSession).toHaveBeenCalledTimes(1)
  })
})
