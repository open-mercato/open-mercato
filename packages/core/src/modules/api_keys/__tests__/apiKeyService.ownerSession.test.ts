/** @jest-environment node */
const steps: string[] = []
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/core/modules/auth/lib/authorizationStateLocks', () => ({
  lockRoleWriterAuthorizationState: async () => { steps.push('roles') },
  lockAuthorizationApiKeyRows: async () => [],
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

import { LockMode } from '@mikro-orm/core'
import { Session } from '@open-mercato/core/modules/auth/data/entities'
import { createSessionApiKey } from '../services/apiKeyService'

const input = {
  sessionToken: 'sess_token',
  userId: 'user-1',
  userRoles: ['role-1'],
  tenantId: 'tenant-1',
  organizationId: 'org-1',
}

function buildEm() {
  let inTransaction = false
  return {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      steps.push('key')
      return { id: 'key-1', ...data }
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    isInTransaction: () => inTransaction,
    begin: jest.fn(async () => { inTransaction = true }),
    commit: jest.fn(async () => { inTransaction = false }),
    rollback: jest.fn(async () => { inTransaction = false }),
  }
}

describe('createSessionApiKey for a signed-in session', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    steps.length = 0
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity !== Session) return null
      steps.push('session')
      return { id: 'session-1' }
    })
  })

  it('holds the session row, after the role locks, while it creates the key', async () => {
    const em = buildEm()

    await createSessionApiKey(em as never, { ...input, ownerSessionId: 'session-1' })

    expect(steps).toEqual(['roles', 'session', 'key'])
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      Session,
      { id: 'session-1', user: 'user-1', deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId: 'tenant-1', organizationId: null },
    )
    expect(em.commit).toHaveBeenCalledTimes(1)
  })

  it('creates no key once the session has ended', async () => {
    mockFindOneWithDecryption.mockResolvedValue(null)
    const em = buildEm()

    await expect(createSessionApiKey(em as never, { ...input, ownerSessionId: 'session-1' }))
      .rejects.toMatchObject({ status: 401, body: { error: 'Your session has ended. Sign in again.' } })

    expect(em.create).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
  })

  it.each([undefined, null])('creates the key for a caller without a session (%s)', async (ownerSessionId) => {
    const em = buildEm()

    await expect(createSessionApiKey(em as never, { ...input, ownerSessionId })).resolves.toMatchObject({ keyId: 'key-1' })

    expect(steps).toEqual(['roles', 'key'])
  })
})
