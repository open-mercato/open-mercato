/** @jest-environment node */

import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const registeredHandlers = new Map<string, CommandHandler<unknown, unknown>>()
const mockRequireAdminScope = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockEnforceOptimisticLock = jest.fn()
const mockEmit = jest.fn()
const mockNativeUpdate = jest.fn()
const mockRevokeAllUserSessions = jest.fn()
const mockInvalidateUserCache = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (handler: CommandHandler<unknown, unknown>) => {
    registeredHandlers.set(handler.id, handler)
  },
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: (...args: unknown[]) => mockEnforceOptimisticLock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('../../events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmit(...args),
}))

jest.mock('../admin', () => ({
  adminLog: () => jest.fn(),
  requireAdminScope: (...args: unknown[]) => mockRequireAdminScope(...args),
}))

import '../users'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

describe('customer_accounts.user.update deactivation session revocation (#14965)', () => {
  const updateUser = registeredHandlers.get('customer_accounts.user.update')!
  let tx: {
    nativeUpdate: jest.Mock
    nativeDelete: jest.Mock
    flush: jest.Mock
    persist: jest.Mock
    create: jest.Mock
  }

  const ctx = {
    container: {
      resolve: jest.fn((token: string) => {
        if (token === 'customerSessionService') return { revokeAllUserSessions: mockRevokeAllUserSessions }
        if (token === 'customerRbacService') return { invalidateUserCache: mockInvalidateUserCache }
        return null
      }),
    },
    auth: { sub: 'admin-1', tenantId: TENANT_ID, orgId: ORG_ID },
  } as unknown as CommandRuntimeContext

  beforeEach(() => {
    jest.clearAllMocks()
    tx = {
      nativeUpdate: mockNativeUpdate,
      nativeDelete: jest.fn(),
      flush: jest.fn(),
      persist: jest.fn(),
      create: jest.fn(),
    }
    const em = {
      transactional: jest.fn(async (fn: (manager: typeof tx) => Promise<unknown>) => fn(tx)),
    }
    mockRequireAdminScope.mockResolvedValue({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      actorId: 'admin-1',
      em,
      translate: (_key: string, fallback?: string) => fallback ?? _key,
    })
    mockFindOneWithDecryption.mockResolvedValue({
      id: USER_ID,
      email: 'portal@example.com',
      displayName: 'Portal User',
      isActive: true,
      customerEntityId: null,
      personEntityId: null,
      updatedAt: new Date('2026-12-30T10:00:00.000Z'),
      createdAt: new Date('2026-12-30T09:00:00.000Z'),
    })
    mockEnforceOptimisticLock.mockResolvedValue(undefined)
    mockFindWithDecryption.mockResolvedValue([])
    mockEmit.mockResolvedValue(undefined)
    mockNativeUpdate.mockResolvedValue(1)
    mockRevokeAllUserSessions.mockResolvedValue(undefined)
    mockInvalidateUserCache.mockResolvedValue(undefined)
  })

  it('revokes all user sessions in the same transaction and invalidates RBAC cache when isActive is set to false', async () => {
    await updateUser.execute({ id: USER_ID, isActive: false }, ctx)

    expect(mockNativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: ORG_ID, id: USER_ID },
      expect.objectContaining({ isActive: false, updatedAt: expect.any(Date) }),
    )
    expect(mockRevokeAllUserSessions).toHaveBeenCalledTimes(1)
    expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(USER_ID, tx)
    expect(mockNativeUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      mockRevokeAllUserSessions.mock.invocationCallOrder[0],
    )
    expect(mockInvalidateUserCache).toHaveBeenCalledTimes(1)
    expect(mockInvalidateUserCache).toHaveBeenCalledWith(USER_ID, TENANT_ID)
  })

  it('also revokes any lingering sessions when saving an already-inactive user with isActive: false', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: USER_ID,
      email: 'portal@example.com',
      displayName: 'Portal User',
      isActive: false,
      customerEntityId: null,
      personEntityId: null,
      updatedAt: new Date('2026-12-30T10:00:00.000Z'),
      createdAt: new Date('2026-12-30T09:00:00.000Z'),
    })

    await updateUser.execute({ id: USER_ID, isActive: false }, ctx)

    expect(mockRevokeAllUserSessions).toHaveBeenCalledTimes(1)
    expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(USER_ID, tx)
    expect(mockInvalidateUserCache).toHaveBeenCalledWith(USER_ID, TENANT_ID)
  })

  it('does not revoke sessions when reactivating a user (isActive: true)', async () => {
    await updateUser.execute({ id: USER_ID, isActive: true }, ctx)

    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
  })

  it('does not revoke sessions when isActive is omitted', async () => {
    await updateUser.execute({ id: USER_ID, displayName: 'Updated Name' }, ctx)

    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
  })

  it('does not revoke sessions when optimistic lock check rejects the update', async () => {
    mockEnforceOptimisticLock.mockRejectedValueOnce(new Error('optimistic_lock_conflict'))

    await expect(updateUser.execute({ id: USER_ID, isActive: false }, ctx)).rejects.toThrow('optimistic_lock_conflict')

    expect(mockNativeUpdate).not.toHaveBeenCalled()
    expect(mockRevokeAllUserSessions).not.toHaveBeenCalled()
    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
  })

  it('aborts without invalidating cache or emitting user.updated when session revocation fails inside the transaction', async () => {
    mockRevokeAllUserSessions.mockRejectedValueOnce(new Error('session revocation failed'))

    await expect(updateUser.execute({ id: USER_ID, isActive: false }, ctx)).rejects.toThrow('session revocation failed')

    expect(mockInvalidateUserCache).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('revokes sessions in-tx and invalidates RBAC cache post-commit on a combined displayName + isActive:false + roleIds update', async () => {
    const roleId = '44444444-4444-4444-8444-444444444444'
    const events: string[] = []
    mockFindWithDecryption.mockResolvedValueOnce([{ id: roleId, name: 'Buyer', slug: 'buyer' }])
    mockRevokeAllUserSessions.mockImplementationOnce(async () => {
      events.push('revokeAllUserSessions')
    })
    mockInvalidateUserCache.mockImplementationOnce(async () => {
      events.push('invalidateUserCache')
    })
    const transactional = jest.fn(async (fn: (manager: typeof tx) => Promise<unknown>) => {
      const result = await fn(tx)
      events.push('txCommitted')
      return result
    })
    mockRequireAdminScope.mockResolvedValueOnce({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      actorId: 'admin-1',
      em: { transactional },
      translate: (_key: string, fallback?: string) => fallback ?? _key,
    })

    await updateUser.execute({
      id: USER_ID,
      displayName: 'Deactivated User',
      isActive: false,
      roleIds: [roleId],
    }, ctx)

    expect(mockRevokeAllUserSessions).toHaveBeenCalledWith(USER_ID, tx)
    expect(mockInvalidateUserCache).toHaveBeenCalledTimes(1)
    expect(mockInvalidateUserCache).toHaveBeenCalledWith(USER_ID, TENANT_ID)
    expect(events).toEqual(['revokeAllUserSessions', 'txCommitted', 'invalidateUserCache'])
  })
})
