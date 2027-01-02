/** @jest-environment node */
import { POST } from '@open-mercato/core/modules/customer_accounts/api/invitations/accept'
import {
  type CustomerInvitationService,
  CustomerInvitationEmailConflictError,
} from '@open-mercato/core/modules/customer_accounts/services/customerInvitationService'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'

const mockAcceptInvitation = jest.fn()
const mockGetEffectiveFeatures = jest.fn()
const mockCreateSession = jest.fn()
const mockEmitCustomerAccountsEvent = jest.fn()
const mockResolveTranslations = jest.fn()
const mockRunDatabaseContext = jest.fn((_context: unknown, callback: () => unknown) => callback())
const mockLockAuthorizationState = jest.fn()
const mockFindInviter = jest.fn()
const mockCheckInviterFeatures = jest.fn()

const mockContainer = {
  dispose: jest.fn(async () => undefined),
  resolve: jest.fn((token: string) => {
    if (token === 'customerInvitationService') return { acceptInvitation: mockAcceptInvitation }
    if (token === 'customerSessionService') return { createSession: mockCreateSession }
    if (token === 'customerRbacService') return { getEffectiveFeatures: mockGetEffectiveFeatures }
    if (token === 'rbacService') return { userHasAllFeaturesWithEntityManager: mockCheckInviterFeatures }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  runWithDatabaseExecutionContext: (context: unknown, callback: () => unknown) => mockRunDatabaseContext(context, callback),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => mockResolveTranslations()),
}))

jest.mock('@open-mercato/core/modules/auth/lib/authorizationStateLocks', () => ({
  lockAuthorizationState: (...args: unknown[]) => mockLockAuthorizationState(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindInviter(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn((...args: unknown[]) => {
    return mockEmitCustomerAccountsEvent(...args)
  }),
}))

function acceptRequest(): Request {
  return new Request('http://localhost/api/customer_accounts/invitations/accept', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'raw-token', password: 'Secret12345!', displayName: 'New User' }),
  })
}

describe('POST /api/customer_accounts/invitations/accept', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEmitCustomerAccountsEvent.mockResolvedValue(undefined)
    mockGetEffectiveFeatures.mockResolvedValue(['portal.dashboard.view'])
    mockCreateSession.mockResolvedValue({ rawToken: 'session-token', jwt: 'jwt-token' })
    mockResolveTranslations.mockReturnValue({
      translate: (_key: string, fallback: string) => fallback,
    })
  })

  it('answers 409 with the translated conflict message when the invited email already has a portal account (#5899)', async () => {
    mockAcceptInvitation.mockRejectedValue(new CustomerInvitationEmailConflictError('taken@example.com'))

    const res = await POST(acceptRequest())
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: 'An account with this email address already exists',
    })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
  })

  it('recognises the conflict across a bundle boundary via the marker, not instanceof', async () => {
    // The accept route resolves the service through DI and can be bundled into a
    // different chunk than the service module, so `instanceof` between the two
    // copies of the error class is unreliable — only the Symbol.for marker survives.
    const duplicateModuleError = Object.assign(new Error('[internal] An account with this email address already exists'), {
      name: 'CustomerInvitationEmailConflictError',
      email: 'taken@example.com',
      [Symbol.for('@open-mercato/CustomerInvitationEmailConflictError')]: true,
    })
    mockAcceptInvitation.mockRejectedValue(duplicateModuleError)

    const res = await POST(acceptRequest())
    expect(res.status).toBe(409)
  })

  it('lets unrelated service failures propagate instead of masking them as a conflict', async () => {
    mockAcceptInvitation.mockRejectedValue(new Error('connection lost'))

    await expect(POST(acceptRequest())).rejects.toThrow('connection lost')
  })

  it('answers 400 when the invitation token is invalid or expired', async () => {
    mockAcceptInvitation.mockResolvedValue(null)

    const res = await POST(acceptRequest())
    expect(res.status).toBe(400)
    expect(mockRunDatabaseContext).not.toHaveBeenCalled()
    await expect(res.json()).resolves.toMatchObject({ ok: false })
  })

  it('checks the inviter and current grants using the invitation transaction', async () => {
    type AuthorizeInviter = NonNullable<Parameters<CustomerInvitationService['acceptInvitation']>[3]>
    const transactionEm = {} as EntityManager
    const inviterUserId = 'inviter-1'
    const scope = { tenantId: 'tenant-1', organizationId: 'organization-1' }
    mockFindInviter.mockResolvedValueOnce({ id: inviterUserId })
    mockCheckInviterFeatures.mockResolvedValueOnce(false)
    mockAcceptInvitation.mockImplementationOnce(async (
      _token: string,
      _password: string,
      _displayName: string,
      authorize: AuthorizeInviter,
    ) => {
      expect(await authorize(inviterUserId, scope, transactionEm)).toBe(false)
      return null
    })

    const res = await POST(acceptRequest())

    expect(res.status).toBe(400)
    expect(mockLockAuthorizationState).toHaveBeenCalledWith(transactionEm, { userIds: [inviterUserId] })
    expect(mockFindInviter).toHaveBeenCalledWith(
      transactionEm,
      User,
      { id: inviterUserId, deletedAt: null, isConfirmed: true },
      { fields: ['id'], refresh: true },
    )
    expect(mockCheckInviterFeatures).toHaveBeenCalledWith(
      transactionEm,
      inviterUserId,
      ['customer_accounts.invite', 'customer_accounts.roles.manage'],
      scope,
    )
    expect(mockLockAuthorizationState.mock.invocationCallOrder[0]).toBeLessThan(mockCheckInviterFeatures.mock.invocationCallOrder[0])
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it('still creates the account and signs the invitee in on the happy path', async () => {
    const acceptedInvitation = {
      user: {
        id: '33333333-3333-4333-8333-333333333333',
        email: 'new@example.com',
        displayName: 'New User',
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
      },
      invitation: { id: 'inv-1' },
    }
    mockAcceptInvitation.mockResolvedValueOnce(acceptedInvitation)

    const res = await POST(acceptRequest())
    expect(res.status).toBe(201)
    await expect(res.json()).resolves.toMatchObject({ ok: true, user: { email: 'new@example.com' } })
    expect(mockCreateSession).toHaveBeenCalledTimes(1)
    expect(mockRunDatabaseContext).toHaveBeenCalledWith({ kind: 'tenant', tenantId: '11111111-1111-4111-8111-111111111111', source: 'public-token', operation: 'customer-invitation-accepted' }, expect.any(Function))
    expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledWith(
      'customer_accounts.invitation.accepted',
      expect.objectContaining({
        invitationId: 'inv-1',
        userId: acceptedInvitation.user.id,
        tenantId: acceptedInvitation.user.tenantId,
        organizationId: acceptedInvitation.user.organizationId,
      }),
    )
  })

  it.each(['deadline', 'transient_db'] as const)(
    'reports unavailable sign-in after accepting the invitation for %s',
    async (reason) => {
      const acceptedInvitation = {
        user: {
          id: '33333333-3333-4333-8333-333333333333',
          email: 'new@example.com',
          displayName: 'New User',
          tenantId: '11111111-1111-4111-8111-111111111111',
          organizationId: '22222222-2222-4222-8222-222222222222',
        },
        invitation: { id: 'inv-1' },
      }
      mockAcceptInvitation.mockResolvedValueOnce(acceptedInvitation).mockResolvedValueOnce(null)
      mockCreateSession.mockRejectedValueOnce(new AdvisoryLockUnavailableError(reason, 'synthetic-lock-key'))
      const translate = jest.fn((key: string) => `translated:${key}`)
      mockResolveTranslations.mockReturnValue({ translate })

      const res = await POST(acceptRequest())

      expect(res.status).toBe(503)
      expect(res.headers.get('retry-after')).toBeNull()
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('set-cookie')).toBeNull()
      await expect(res.json()).resolves.toEqual({ ok: false, error: 'translated:customer_accounts.errors.busy' })
      expect(mockEmitCustomerAccountsEvent.mock.calls.map(([name]) => name)).toEqual([
        'customer_accounts.user.created',
        'customer_accounts.invitation.accepted',
      ])

      expect((await POST(acceptRequest())).status).toBe(400)
      expect(mockCreateSession).toHaveBeenCalledTimes(1)
      expect(mockEmitCustomerAccountsEvent).toHaveBeenCalledTimes(2)
    },
  )

  it.each([
    new AdvisoryLockUnavailableError('commit_unknown', 'synthetic-lock-key'),
    new Error('Unrelated session failure'),
  ])('leaves %s to the API error handler', async (error) => {
    mockAcceptInvitation.mockResolvedValueOnce({
      user: {
        id: '33333333-3333-4333-8333-333333333333',
        email: 'new@example.com',
        displayName: 'New User',
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
      },
      invitation: { id: 'inv-1' },
    })
    mockCreateSession.mockRejectedValueOnce(error)

    await expect(POST(acceptRequest())).rejects.toBe(error)
    expect(mockEmitCustomerAccountsEvent).not.toHaveBeenCalled()
  })

  it('does not classify a lock failure from invitation acceptance as a session failure', async () => {
    const error = new AdvisoryLockUnavailableError('transient_db', 'synthetic-lock-key')
    mockAcceptInvitation.mockRejectedValueOnce(error)

    await expect(POST(acceptRequest())).rejects.toBe(error)
    expect(mockCreateSession).not.toHaveBeenCalled()
  })
})
