import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { ApiKey } from '../../data/entities'
import { privacy } from '../../privacy'
import userDeletedCleanup, { metadata as subscriberMetadata } from '../../subscribers/user-deleted-cleanup'
import { createApiKeysPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('apiKeysPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const userId = '00000000-0000-4000-8000-000000000010'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares a valid privacy module declaration', () => {
    const validated = validatePrivacyDeclaration('api_keys', privacy)
    expect(validated.dataClasses[0]?.id).toBe('api_keys.session_keys')
    expect(validated.dataClasses[0]?.tables).toEqual(['api_keys'])
  })

  it('queries by sessionUserId or actingUserId and exports name and dates without secrets', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'key-1',
        name: 'AI Chat Session Key',
        description: 'Ephemeral session key',
        tenantId,
        organizationId: orgId,
        sessionUserId: userId,
        actingUserId: null,
        createdBy: userId,
        keyHash: '$2b$10$secret-bcrypt-hash',
        keyPrefix: 'omk_secret_prefix',
        sessionTokenHash: 'sha256-session-token-hash',
        sessionToken: 'legacy-session-token',
        sessionSecretEncrypted: 'aes-gcm-secret-blob',
        opencodeSessionId: 'oc-session-secret',
        lastUsedAt: new Date('2026-12-01T12:00:00.000Z'),
        expiresAt: new Date('2026-12-01T14:00:00.000Z'),
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-01T12:00:00.000Z'),
        deletedAt: null,
      },
      {
        id: 'key-2',
        name: '__workflow_inst-1__',
        description: 'One-time workflow key',
        tenantId,
        organizationId: orgId,
        sessionUserId: null,
        actingUserId: userId,
        createdBy: null,
        keyHash: '$2b$10$secret-bcrypt-hash-2',
        keyPrefix: 'omk_secret_prefix_2',
        lastUsedAt: null,
        expiresAt: new Date('2026-12-01T14:05:00.000Z'),
        createdAt: new Date('2026-12-01T10:05:00.000Z'),
        updatedAt: new Date('2026-12-01T10:05:01.000Z'),
        deletedAt: new Date('2026-12-01T10:05:01.000Z'),
      },
    ])

    const handler = createApiKeysPrivacyHandler({} as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const count = await handler.countSubject!(request)
    expect(count).toEqual({ sections: [{ key: 'api_keys', records: 2 }], files: 0 })
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      ApiKey,
      {
        tenantId,
        $and: [
          { $or: [{ sessionUserId: userId }, { actingUserId: userId }] },
          { $or: [{ organizationId: orgId }, { organizationId: null }] },
        ],
      },
      expect.anything(),
      { tenantId, organizationId: orgId },
    )

    const exported = await handler.exportSubject(request)
    const serialized = JSON.stringify(exported)
    expect(serialized).not.toContain('secret-bcrypt-hash')
    expect(serialized).not.toContain('omk_secret_prefix')
    expect(serialized).not.toContain('sha256-session-token-hash')
    expect(serialized).not.toContain('legacy-session-token')
    expect(serialized).not.toContain('aes-gcm-secret-blob')
    expect(serialized).not.toContain('oc-session-secret')
    expect(serialized).not.toContain('keyHash')
    expect(serialized).not.toContain('keyPrefix')
    expect(exported.sections[0]?.records).toHaveLength(2)
    expect(exported.sections[0]?.records[0]).toMatchObject({
      id: 'key-1',
      name: 'AI Chat Session Key',
      organizationId: orgId,
    })
    expect(exported.sections[0]?.records[1]).toMatchObject({
      id: 'key-2',
      name: '__workflow_inst-1__',
      organizationId: orgId,
    })
  })

  it('supports dryRun and deletes only sessionUserId or actingUserId keys on erase (never createdBy)', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: 'key-1', sessionUserId: userId, tenantId, organizationId: orgId },
      { id: 'key-2', actingUserId: userId, tenantId, organizationId: orgId },
    ])
    const nativeDelete = jest.fn().mockResolvedValue(2)
    const handler = createApiKeysPrivacyHandler({ nativeDelete } as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const dry = await handler.eraseSubject!(request, { dryRun: true })
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(dry.deleted).toBe(2)
    expect(dry.deletedRefs).toEqual([
      { entityType: 'api_keys:api_key', recordId: 'key-1', organizationId: orgId },
      { entityType: 'api_keys:api_key', recordId: 'key-2', organizationId: orgId },
    ])

    const applied = await handler.eraseSubject!(request, { dryRun: false })
    expect(applied.deleted).toBe(2)
    expect(nativeDelete).toHaveBeenCalledWith(ApiKey, {
      id: { $in: ['key-1', 'key-2'] },
      tenantId,
      $or: [{ sessionUserId: userId }, { actingUserId: userId }],
    })
  })

  it('cleans up session and actingUserId API keys on auth.user.deleted and fails closed when invalid', async () => {
    expect(subscriberMetadata).toEqual({
      event: 'auth.user.deleted',
      persistent: true,
      id: 'api_keys:user-deleted-cleanup',
    })

    const nativeDelete = jest.fn().mockResolvedValue(1)
    const em = { fork: jest.fn(() => ({ nativeDelete })) }
    const ctx = { resolve: jest.fn(() => em) }

    await userDeletedCleanup({ id: userId }, ctx)
    expect(em.fork).not.toHaveBeenCalled()

    findWithDecryptionMock.mockResolvedValue([{ id: 'key-1', organizationId: null }])
    await userDeletedCleanup({ id: userId, tenantId }, ctx)
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      ApiKey,
      {
        tenantId,
        $or: [{ sessionUserId: userId }, { actingUserId: userId }],
      },
      expect.anything(),
      { tenantId, organizationId: null },
    )
    expect(nativeDelete).toHaveBeenCalledWith(ApiKey, {
      id: { $in: ['key-1'] },
      tenantId,
      $or: [{ sessionUserId: userId }, { actingUserId: userId }],
    })
  })
})
