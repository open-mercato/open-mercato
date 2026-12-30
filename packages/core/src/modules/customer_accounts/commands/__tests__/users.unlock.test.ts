/** @jest-environment node */

import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const registeredHandlers = new Map<string, CommandHandler<unknown, unknown>>()
const mockRequireAdminScope = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockEnforceOptimisticLock = jest.fn()
const mockEmit = jest.fn()
const mockNativeUpdate = jest.fn()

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
  findWithDecryption: jest.fn(async () => []),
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

describe('customer_accounts.user.update admin unlock (#13956)', () => {
  const updateUser = registeredHandlers.get('customer_accounts.user.update')!

  beforeEach(() => {
    jest.clearAllMocks()
    const tx = {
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
      customerEntityId: null,
      personEntityId: null,
      failedLoginAttempts: 5,
      lockedUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date('2026-12-26T10:00:00.000Z'),
      createdAt: new Date('2026-12-26T09:00:00.000Z'),
    })
    mockEnforceOptimisticLock.mockResolvedValue(undefined)
    mockEmit.mockResolvedValue(undefined)
    mockNativeUpdate.mockResolvedValue(1)
  })

  const ctx = {
    container: { resolve: jest.fn() },
    auth: { sub: 'admin-1', tenantId: TENANT_ID, orgId: ORG_ID },
  } as unknown as CommandRuntimeContext

  it('resets failedLoginAttempts to 0 when admin clears lockedUntil with null', async () => {
    await updateUser.execute({ id: USER_ID, lockedUntil: null }, ctx)

    expect(mockNativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: ORG_ID, id: USER_ID },
      expect.objectContaining({
        lockedUntil: null,
        failedLoginAttempts: 0,
      }),
    )
  })

  it('resets failedLoginAttempts to 0 when admin sets lockedUntil to a past timestamp', async () => {
    const pastIso = new Date(Date.now() - 60_000).toISOString()

    await updateUser.execute({ id: USER_ID, lockedUntil: pastIso }, ctx)

    expect(mockNativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: ORG_ID, id: USER_ID },
      expect.objectContaining({
        lockedUntil: new Date(pastIso),
        failedLoginAttempts: 0,
      }),
    )
  })

  it('does not reset failedLoginAttempts when admin sets lockedUntil in the future', async () => {
    const futureIso = new Date(Date.now() + 30 * 60_000).toISOString()

    await updateUser.execute({ id: USER_ID, lockedUntil: futureIso }, ctx)

    const [, , updates] = mockNativeUpdate.mock.calls[0] as [unknown, unknown, Record<string, unknown>]
    expect(updates.lockedUntil).toEqual(new Date(futureIso))
    expect(updates).not.toHaveProperty('failedLoginAttempts')
  })

  it('leaves lockedUntil and failedLoginAttempts untouched when lockedUntil is omitted', async () => {
    await updateUser.execute({ id: USER_ID, isActive: true }, ctx)

    const [, , updates] = mockNativeUpdate.mock.calls[0] as [unknown, unknown, Record<string, unknown>]
    expect(updates).not.toHaveProperty('lockedUntil')
    expect(updates).not.toHaveProperty('failedLoginAttempts')
  })
})
