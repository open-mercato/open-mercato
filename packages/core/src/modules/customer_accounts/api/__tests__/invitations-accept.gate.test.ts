/** @jest-environment node */
import { POST } from '@open-mercato/core/modules/customer_accounts/api/invitations/accept'
import type {
  CustomerSecondFactorGateDecision,
  CustomerSecondFactorGateInput,
} from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'

const mockEvaluate = jest.fn<Promise<CustomerSecondFactorGateDecision>, [CustomerSecondFactorGateInput]>()
const mockAcceptInvitation = jest.fn()
const mockCreateSession = jest.fn()
const mockEmitCustomerAccountsEvent = jest.fn()
const mockReportError = jest.fn()
const mockFindOrganizationInTenant = jest.fn()
let mockGateMode: 'registered' | 'absent' = 'registered'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const user = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'new@example.com',
  displayName: 'New User',
  tenantId,
  organizationId,
}

const mockContainer = {
  dispose: jest.fn(async () => undefined),
  resolve: jest.fn((token: string) => {
    if (token === 'customerInvitationService') return { acceptInvitation: mockAcceptInvitation }
    if (token === 'customerSessionService') return { createSession: mockCreateSession }
    if (token === 'customerRbacService') return { getEffectiveFeatures: jest.fn(async () => ['portal.dashboard.view']) }
    if (token === 'customerAuthSecondFactorGate') return mockGateMode === 'registered' ? { evaluate: mockEvaluate } : null
    if (token === 'em') return {}
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  runWithDatabaseExecutionContext: (_context: unknown, callback: () => unknown) => callback(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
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

function acceptRequest(): Request {
  return new Request('http://localhost/api/customer_accounts/invitations/accept', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'raw-token', password: 'Secret12345!', displayName: 'New User' }),
  })
}

function emittedEventIds(): unknown[] {
  return mockEmitCustomerAccountsEvent.mock.calls.map((call) => call[0])
}

const interceptBody = { ok: true, mfa_required: true, mfa_step: 'enroll', redirect: '/acme/portal/mfa/setup' }

describe('POST /api/customer_accounts/invitations/accept — second-factor gate', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGateMode = 'registered'
    mockAcceptInvitation.mockResolvedValue({ user, invitation: { id: 'inv-1' } })
    mockCreateSession.mockResolvedValue({ rawToken: 'session-token', jwt: 'jwt-token' })
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
    mockFindOrganizationInTenant.mockResolvedValue({ slug: 'acme' })
  })

  it('mints the session when the gate passes', async () => {
    mockEvaluate.mockResolvedValue({ action: 'pass' })

    const res = await POST(acceptRequest())

    expect(res.status).toBe(201)
    expect(mockEvaluate).toHaveBeenCalledWith(expect.objectContaining({
      user,
      tenantId,
      organizationId,
      flow: 'invitation',
      orgSlug: 'acme',
    }))
    expect(mockAcceptInvitation.mock.invocationCallOrder[0]).toBeLessThan(mockEvaluate.mock.invocationCallOrder[0])
    expect(mockCreateSession).toHaveBeenCalledTimes(1)
    expect(emittedEventIds()).toEqual(['customer_accounts.user.created', 'customer_accounts.invitation.accepted'])
    expect(mockCreateSession.mock.invocationCallOrder[0]).toBeLessThan(mockEmitCustomerAccountsEvent.mock.invocationCallOrder[0])
  })

  it('returns the gate body without minting a session but still records the account creation when the gate intercepts', async () => {
    mockEvaluate.mockResolvedValue({
      action: 'intercept',
      status: 200,
      body: interceptBody,
      cookies: [{ name: 'customer_mfa_pending', value: 'pending-jwt', maxAgeSeconds: 600, path: '/api/security/portal/mfa' }],
    })

    const res = await POST(acceptRequest())

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual(interceptBody)
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(emittedEventIds()).toEqual(['customer_accounts.user.created', 'customer_accounts.invitation.accepted'])
    expect(res.cookies.get('customer_mfa_pending')).toMatchObject({ value: 'pending-jwt', httpOnly: true, maxAge: 600 })
    expect(res.cookies.get('customer_auth_token')).toMatchObject({ value: '', maxAge: 0 })
    expect(res.cookies.get('customer_session_token')).toMatchObject({ value: '', maxAge: 0 })
  })

  it('fails closed with 503 when the gate throws', async () => {
    mockEvaluate.mockRejectedValue(new Error('db down'))

    const res = await POST(acceptRequest())

    expect(res.status).toBe(503)
    await expect(res.json()).resolves.toEqual({
      ok: false,
      error: 'Sign-in is temporarily unavailable. Please try again later.',
    })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(emittedEventIds()).toEqual(['customer_accounts.user.created', 'customer_accounts.invitation.accepted'])
  })

  it('behaves exactly as before when no gate is registered', async () => {
    mockGateMode = 'absent'

    const res = await POST(acceptRequest())

    expect(res.status).toBe(201)
    expect(mockEvaluate).not.toHaveBeenCalled()
    expect(mockCreateSession).toHaveBeenCalledTimes(1)
  })
})
