/** @jest-environment node */
const mockLockUserBoundApiKeys = jest.fn()
const mockRevokeUserBoundApiKeys = jest.fn()

jest.mock('@open-mercato/core/modules/api_keys/lib/userBoundKeys', () => ({
  lockUserBoundApiKeys: (...args: unknown[]) => mockLockUserBoundApiKeys(...args),
  revokeUserBoundApiKeys: (...args: unknown[]) => mockRevokeUserBoundApiKeys(...args),
}))

import { LockMode } from '@mikro-orm/core'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import authCommands from '../cli'
import { LoginToken, PasswordReset, Session, User } from '../data/entities'

jest.mock('@open-mercato/shared/lib/auth/passwordHasher')
jest.mock('@open-mercato/shared/lib/di/container')
jest.mock('@open-mercato/shared/lib/encryption/find')

const setPassword = authCommands.find((command) => command.command === 'set-password')!
const password = 'Example4!Fixture'
const scope = {
  tenantId: '5c6e0cb4-8c99-449b-bfbf-1545add70fa6',
  organizationId: 'ebdd9f5b-d951-4750-9e83-d8292cf2306b',
}
const email = 'staff@example.test'
const id = '1c73175a-6642-4c7e-a792-e019e9486353'

describe('mercato auth set-password', () => {
  const hash = jest.fn().mockResolvedValue('updated-hash')
  const transaction = { flush: jest.fn(), nativeDelete: jest.fn() }
  const em = { transactional: jest.fn((run: (manager: typeof transaction) => Promise<boolean>) => run(transaction)) }
  const actionLog = { log: jest.fn() }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    jest.mocked(getPasswordHasher).mockReturnValue({ hash } as ReturnType<typeof getPasswordHasher>)
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: (name: string) => (name === 'actionLogService' ? actionLog : em),
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  })

  afterEach(() => jest.restoreAllMocks())

  it('updates the password and retires credentials within the scoped transaction', async () => {
    const user = Object.assign(new User(), { id, email, ...scope })
    jest.mocked(findOneWithDecryption).mockResolvedValue(user)

    await setPassword.run(['--email', email, '--password', password])

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(findOneWithDecryption).toHaveBeenNthCalledWith(
      1,
      em,
      User,
      expect.objectContaining({ deletedAt: null }),
      undefined,
      { tenantId: null, organizationId: null },
    )
    expect(findOneWithDecryption).toHaveBeenLastCalledWith(
      transaction,
      User,
      expect.objectContaining({ id, ...scope, deletedAt: null }),
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      scope,
    )
    expect(user.passwordHash).toBe('updated-hash')
    expect(transaction.flush).toHaveBeenCalledTimes(1)
    expect(transaction.nativeDelete.mock.calls).toEqual([
      [PasswordReset, { user: id, usedAt: null }],
      [LoginToken, { user: id, usedAt: null }],
      [Session, { user: id }],
    ])
    expect(mockLockUserBoundApiKeys).toHaveBeenCalledWith(transaction, id)
    expect(mockLockUserBoundApiKeys.mock.invocationCallOrder[0])
      .toBeLessThan(jest.mocked(findOneWithDecryption).mock.invocationCallOrder[1])
    expect(mockRevokeUserBoundApiKeys.mock.calls).toEqual([
      [transaction, { userId: id, actorUserId: 'system:cli', actionLog }],
    ])
    expect(mockRevokeUserBoundApiKeys.mock.invocationCallOrder[0])
      .toBeGreaterThan(transaction.nativeDelete.mock.invocationCallOrder[2])
  })

  it('leaves credentials untouched when the user is deleted before the transaction lock', async () => {
    const user = Object.assign(new User(), { id, email, ...scope })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(user).mockResolvedValueOnce(null)

    await setPassword.run(['--email', email, '--password', password])

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(transaction.flush).not.toHaveBeenCalled()
    expect(transaction.nativeDelete).not.toHaveBeenCalled()
    expect(mockRevokeUserBoundApiKeys).not.toHaveBeenCalled()
  })

  it('leaves credentials untouched when the password fails validation', async () => {
    await setPassword.run(['--email', email, '--password', 'short'])

    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(hash).not.toHaveBeenCalled()
    expect(em.transactional).not.toHaveBeenCalled()
  })

  it('leaves credentials untouched when the user cannot be found', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValue(null)

    await setPassword.run(['--email', email, '--password', password])

    expect(hash).not.toHaveBeenCalled()
    expect(em.transactional).not.toHaveBeenCalled()
  })
})
