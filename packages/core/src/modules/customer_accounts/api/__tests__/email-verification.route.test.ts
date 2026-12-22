/** @jest-environment node */

import { CustomerUser } from '../../data/entities'
import { verifyCustomerEmail } from '../../lib/verifyCustomerEmail'
import { POST as verifyEmail } from '../email/verify'
import { POST as verifyMagicLink } from '../magic-link/verify'

const mockVerifyToken = jest.fn()
const mockUpdatePassword = jest.fn()
const mockRevoke = jest.fn()
const mockCreateSession = jest.fn()
const mockEmit = jest.fn()
const mockFindUser = jest.fn()
const mockTx = { nativeUpdate: jest.fn() }
const mockTransactional = jest.fn(async (operation: (tx: typeof mockTx) => unknown) => operation(mockTx))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => (({
      em: { transactional: mockTransactional },
      customerTokenService: { verifyEmailToken: mockVerifyToken },
      customerUserService: {
        updatePassword: mockUpdatePassword,
        resetFailedAttempts: jest.fn(),
        updateLastLoginAt: jest.fn(),
      },
      customerSessionService: { revokeAllUserSessions: mockRevoke, createSession: mockCreateSession },
      customerRbacService: { getEffectiveFeatures: jest.fn(async () => []) },
    }) as Record<string, unknown>)[key],
  }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindUser(...args),
}))
jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmit(...args),
}))

const identity = { userId: 'customer-id', tenantId: 'tenant-id' }
const organizationId = 'organization-id'
const signup = {
  id: identity.userId,
  tenantId: identity.tenantId,
  organizationId,
  createdAt: new Date(),
  email: 'fixture@example.test',
  emailVerifiedAt: null,
  passwordHash: 'legacy-pending-digest',
  isActive: true,
}
const scope = { id: identity.userId, tenantId: identity.tenantId, organizationId }

function request(path: string, password?: string) {
  return new Request(`http://localhost/api/customer_accounts/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'verification-fixture', password }),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockVerifyToken.mockResolvedValue({ ...identity, organizationId })
  mockFindUser.mockResolvedValue({ ...signup })
  mockCreateSession.mockResolvedValue({ jwt: 'jwt-fixture', rawToken: 'session-fixture' })
  mockEmit.mockResolvedValue(undefined)
})

test('email verification without a new password clears the prior digest and sessions transactionally', async () => {
  const response = await verifyEmail(request('email/verify'))

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ ok: true, passwordSet: false })
  expect(mockVerifyToken).toHaveBeenCalledWith('verification-fixture', 'email_verification', undefined, mockTx, expect.any(Function))
  expect(mockFindUser).toHaveBeenCalledWith(
    mockTx,
    CustomerUser,
    { ...scope, deletedAt: null },
    expect.anything(),
    { tenantId: identity.tenantId, organizationId },
  )
  expect(mockTx.nativeUpdate).toHaveBeenCalledWith(CustomerUser, scope, {
    emailVerifiedAt: expect.any(Date),
    passwordHash: null,
  })
  expect(mockRevoke).toHaveBeenCalledWith(identity.userId, mockTx)
  expect(mockEmit).toHaveBeenCalledWith('customer_accounts.email.verified', expect.objectContaining({
    userId: identity.userId, tenantId: identity.tenantId, organizationId,
  }), { tenantId: identity.tenantId, organizationId })
})

test('email verification installs the credential chosen by the token holder', async () => {
  const response = await verifyEmail(request('email/verify', 'Password-chosen-after-proof1'))

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ ok: true, passwordSet: true })
  expect(mockUpdatePassword).toHaveBeenCalledWith(expect.objectContaining(scope), 'Password-chosen-after-proof1', mockTx)
  expect(mockRevoke).toHaveBeenCalledWith(identity.userId, mockTx)
})

test('an older verification link cannot replace an established password', async () => {
  mockFindUser.mockResolvedValueOnce({ ...signup, emailVerifiedAt: new Date() })

  expect((await verifyEmail(request('email/verify', 'Password-fixture1'))).status).toBe(400)
  expect(mockUpdatePassword).not.toHaveBeenCalled()
  expect(mockRevoke).not.toHaveBeenCalled()
})

test('first magic-link sign-in clears credentials and old sessions before creating a new session', async () => {
  const response = await verifyMagicLink(request('magic-link/verify'))

  expect(response.status).toBe(200)
  expect(mockRevoke).toHaveBeenCalledWith(identity.userId, mockTx)
  expect(mockRevoke.mock.invocationCallOrder[0]).toBeLessThan(mockCreateSession.mock.invocationCallOrder[0])
  expect(mockTx.nativeUpdate).toHaveBeenCalledWith(CustomerUser, scope, {
    emailVerifiedAt: expect.any(Date),
    passwordHash: null,
  })
})

test('expired pending registrations cannot be activated', async () => {
  mockFindUser.mockResolvedValueOnce({ ...signup, createdAt: new Date(0) })

  expect((await verifyEmail(request('email/verify', 'Password-fixture1'))).status).toBe(400)
  expect(mockUpdatePassword).not.toHaveBeenCalled()
  expect(mockEmit).not.toHaveBeenCalled()
})

test.each([
  { password: undefined, scenario: 'without a submitted password' },
  { password: 'Password-fixture1', scenario: 'with a submitted password' },
])('staff-initiated email change preserves the existing credential $scenario', async ({ password }) => {
  mockFindUser.mockResolvedValueOnce({
    ...signup,
    createdAt: new Date(0),
    lastLoginAt: null,
    sessionsRevokedAt: new Date(),
    passwordHash: '$2a$10$existing-hash',
  })

  const response = await verifyEmail(request('email/verify', password))

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ ok: true, passwordSet: false })
  expect(mockUpdatePassword).not.toHaveBeenCalled()
  expect(mockVerifyToken).toHaveBeenCalledWith('verification-fixture', 'email_verification', undefined, mockTx, expect.any(Function))
  expect(mockTx.nativeUpdate).toHaveBeenCalledWith(CustomerUser, scope, {
    emailVerifiedAt: expect.any(Date),
  })
  expect(mockRevoke).toHaveBeenCalledWith(identity.userId, mockTx)
  expect(mockEmit).toHaveBeenCalledWith('customer_accounts.email.verified', expect.objectContaining({
    userId: identity.userId, tenantId: identity.tenantId, organizationId,
  }), { tenantId: identity.tenantId, organizationId })
})

test.each([
  { reset: false, updatesPassword: false },
  { reset: true, updatesPassword: true },
])('reverification updates credentials only through password reset (reset: $reset)', async ({ reset, updatesPassword }) => {
  const existingUser = {
    ...signup,
    createdAt: new Date(0),
    lastLoginAt: null,
    sessionsRevokedAt: new Date(),
    passwordHash: 'existing-digest',
  }
  mockFindUser.mockResolvedValueOnce(existingUser)

  const em = mockTx as unknown as Parameters<typeof verifyCustomerEmail>[0]
  const sessions = { revokeAllUserSessions: mockRevoke } as Parameters<typeof verifyCustomerEmail>[2]
  const users = { updatePassword: mockUpdatePassword } as NonNullable<Parameters<typeof verifyCustomerEmail>[3]>['users']
  const result = await verifyCustomerEmail(em, { ...identity, organizationId }, sessions, {
    password: 'Password-fixture1',
    users,
    reset,
  })

  expect(result).toEqual({ user: existingUser, newlyVerified: true, passwordSet: updatesPassword })
  expect(mockUpdatePassword).toHaveBeenCalledTimes(updatesPassword ? 1 : 0)
  expect(mockTx.nativeUpdate).toHaveBeenCalledWith(CustomerUser, scope, { emailVerifiedAt: expect.any(Date) })
  expect(mockRevoke).toHaveBeenCalledWith(identity.userId, mockTx)
})
