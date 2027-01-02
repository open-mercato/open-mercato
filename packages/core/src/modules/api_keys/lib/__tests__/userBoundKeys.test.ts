/** @jest-environment node */
const mockEntityIds = jest.fn()
const mockLockApiKeyRows = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: (...args: unknown[]) => mockEntityIds(...args),
}))
jest.mock('@open-mercato/core/modules/auth/lib/authorizationStateLocks', () => ({
  lockAuthorizationApiKeyRows: (...args: unknown[]) => mockLockApiKeyRows(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import type { ApiKey } from '../../data/entities'
import { MCP_TRANSPORT_KEY_NAME } from '../mcpTransportKey'
import { lockUserBoundApiKeys, revokeUserBoundApiKeys } from '../userBoundKeys'

const userId = '11111111-1111-4111-8111-111111111111'
const otherUserId = '22222222-2222-4222-8222-222222222222'
const tenantId = '33333333-3333-4333-8333-333333333333'
const organizationId = '44444444-4444-4444-8444-444444444444'

function buildKey(id: string, overrides: Partial<ApiKey>): ApiKey {
  return {
    id,
    name: id,
    keyPrefix: `omk_${id}`,
    keyHash: `hash-of-${id}`,
    tenantId,
    organizationId,
    rolesJson: ['role-1'],
    createdBy: userId,
    sessionUserId: null,
    sessionTokenHash: null,
    sessionSecretEncrypted: null,
    expiresAt: null,
    deletedAt: null,
    ...overrides,
  } as ApiKey
}

function buildHarness(rows: ApiKey[]) {
  const em = {
    find: jest.fn(async (_entity: unknown, where: { sessionUserId: string }) => rows.filter((row) => (
      row.sessionUserId === where.sessionUserId
      && !row.deletedAt
      && (!row.expiresAt || row.expiresAt.getTime() > Date.now())
    ))),
    flush: jest.fn(async () => undefined),
  }
  mockLockApiKeyRows.mockImplementation(async (_em: unknown, ids: string[]) => rows.filter((row) => ids.includes(row.id)))
  return { em: em as unknown as EntityManager, find: em.find, log: jest.fn(async () => null) }
}

describe('keys that act as a user', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEntityIds.mockReturnValue({ api_keys: { api_key: 'api_keys:api_key' } })
    mockFindWithDecryption.mockResolvedValue([{ id: 'role-1', name: 'Employee' }])
  })

  it('revokes the personal and session keys bound to the user', async () => {
    const personal = buildKey('personal', { sessionUserId: userId })
    const session = buildKey('session', {
      sessionUserId: userId,
      sessionTokenHash: 'token-hash',
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { em, log } = buildHarness([personal, session])

    await revokeUserBoundApiKeys(em, { userId, actorUserId: userId, actionLog: { log } })

    expect(personal.deletedAt).toBeInstanceOf(Date)
    expect(session.deletedAt).toBeInstanceOf(Date)
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('keeps organization keys the user issued and keys of other users', async () => {
    const organizationKey = buildKey('organization', { createdBy: userId })
    const delegatedKey = buildKey('delegated', { createdBy: userId, actingUserId: userId })
    const otherUserKey = buildKey('other', { createdBy: userId, sessionUserId: otherUserId })
    const { em, log } = buildHarness([organizationKey, delegatedKey, otherUserKey])

    await revokeUserBoundApiKeys(em, { userId, actorUserId: userId, actionLog: { log } })

    expect([organizationKey, delegatedKey, otherUserKey].map((key) => key.deletedAt)).toEqual([null, null, null])
    expect(log).not.toHaveBeenCalled()
  })

  it.each([MCP_TRANSPORT_KEY_NAME, 'staging-mcp'])(
    'keeps the role-less MCP transport key but not a role-carrying key with the same name (%s)',
    async (name) => {
      const transport = buildKey('transport', { name, sessionUserId: userId, rolesJson: [] })
      const withRoles = buildKey('with-roles', { name, sessionUserId: userId })
      const { em, log } = buildHarness([transport, withRoles])

      await revokeUserBoundApiKeys(em, { userId, actorUserId: userId, actionLog: { log } })

      expect(transport.deletedAt).toBeNull()
      expect(withRoles.deletedAt).toBeInstanceOf(Date)
    },
  )

  it.each([
    ['a session token hash', { sessionTokenHash: 'token-hash' }],
    ['a session token', { sessionToken: 'legacy-token' }],
    ['no organization', { organizationId: null }],
    ['no tenant', { tenantId: null }],
  ])('revokes a role-less key with %s', async (_label, overrides) => {
    const key = buildKey('role-less', { sessionUserId: userId, rolesJson: [], ...overrides })
    const { em } = buildHarness([key])

    await revokeUserBoundApiKeys(em, { userId, actorUserId: userId })

    expect(key.deletedAt).toBeInstanceOf(Date)
  })

  it('records who revoked which key, in the same transaction and without credentials', async () => {
    const expiresAt = new Date(Date.now() + 60_000)
    const personal = buildKey('personal', {
      sessionUserId: userId,
      sessionTokenHash: 'token-hash',
      sessionSecretEncrypted: 'sealed-secret',
      expiresAt,
    })
    const { em, log } = buildHarness([personal])

    await revokeUserBoundApiKeys(em, { userId, actorUserId: otherUserId, actionLog: { log } })

    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId,
      actorUserId: otherUserId,
      resourceKind: 'api_keys.key',
      resourceId: 'personal',
      relatedResourceKind: 'auth.user',
      relatedResourceId: userId,
      context: { reason: 'password_changed' },
      snapshotBefore: {
        id: 'personal',
        name: 'personal',
        keyPrefix: 'omk_personal',
        tenantId,
        organizationId,
        roles: [{ id: 'role-1', name: 'Employee' }],
        expiresAt: expiresAt.toISOString(),
      },
    }), em)
    const recorded = JSON.stringify(log.mock.calls[0])
    for (const credential of ['hash-of-personal', 'token-hash', 'sealed-secret']) {
      expect(recorded).not.toContain(credential)
    }
  })

  it('revokes even when no audit log is available', async () => {
    const personal = buildKey('personal', { sessionUserId: userId })
    const { em } = buildHarness([personal])

    await revokeUserBoundApiKeys(em, { userId, actorUserId: null })

    expect(personal.deletedAt).toBeInstanceOf(Date)
  })

  it('reads no keys when the api_keys module is disabled', async () => {
    mockEntityIds.mockReturnValue({})
    const { em, find } = buildHarness([buildKey('personal', { sessionUserId: userId })])

    await lockUserBoundApiKeys(em, userId)
    await revokeUserBoundApiKeys(em, { userId, actorUserId: userId })

    expect(find).not.toHaveBeenCalled()
  })
})
