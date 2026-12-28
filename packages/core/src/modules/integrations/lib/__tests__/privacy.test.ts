import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { IntegrationCredentials } from '../../data/entities'
import { privacy } from '../../privacy'
import userDeletedCleanup, { metadata as subscriberMetadata } from '../../subscribers/user-deleted-cleanup'
import { createCredentialsService } from '../credentials-service'
import { createIntegrationsPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('integrationsPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const userId = '00000000-0000-4000-8000-000000000010'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares a valid privacy module declaration with non-personal tables exempt', () => {
    const validated = validatePrivacyDeclaration('integrations', privacy)
    expect(validated.dataClasses[0]?.id).toBe('integrations.user_credentials')
    expect(validated.dataClasses[0]?.tables).toEqual(['integration_credentials'])
    expect(Object.keys(validated.exemptTables ?? {}).sort()).toEqual([
      'integration_logs',
      'integration_states',
      'sync_external_id_mappings',
    ])
  })

  it('exports metadata only and never leaks credentials or secrets', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'cred-1',
        integrationId: 'gmail_oauth',
        organizationId: orgId,
        tenantId,
        userId,
        credentialKey: 'mailbox-1',
        credentials: { refreshToken: 'oauth-secret-refresh-token', accessToken: 'oauth-secret-access' },
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-02T10:00:00.000Z'),
        deletedAt: null,
      },
    ])

    const handler = createIntegrationsPrivacyHandler({} as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const count = await handler.countSubject!(request)
    expect(count).toEqual({
      sections: [{ key: 'integration_credentials', records: 1 }],
      files: 0,
    })

    // Must explicitly filter by userId (never NULL tenant-wide credentials) and exclude deletedAt filter
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      IntegrationCredentials,
      { tenantId, userId, organizationId: orgId },
      expect.objectContaining({
        fields: expect.not.arrayContaining(['credentials']),
      }),
      { tenantId, organizationId: orgId },
    )

    const exported = await handler.exportSubject(request)
    const serialized = JSON.stringify(exported)
    expect(serialized).not.toContain('oauth-secret-refresh-token')
    expect(serialized).not.toContain('oauth-secret-access')
    expect(serialized).not.toContain('"credentials"')
    expect(exported.sections[0]?.records[0]).toMatchObject({
      id: 'cred-1',
      integrationId: 'gmail_oauth',
      organizationId: orgId,
      credentialKey: 'mailbox-1',
    })
  })

  it('supports dryRun and hard-deletes per-user credentials including soft-deleted rows', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: 'cred-1', integrationId: 'gmail_oauth', organizationId: orgId, userId, deletedAt: null },
      { id: 'cred-2', integrationId: 'gmail_oauth', organizationId: orgId, userId, deletedAt: new Date('2026-12-01T00:00:00.000Z') },
    ])
    const nativeDelete = jest.fn().mockResolvedValue(2)
    const handler = createIntegrationsPrivacyHandler({ nativeDelete } as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const dry = await handler.eraseSubject!(request, { dryRun: true })
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(dry.deleted).toBe(2)
    expect(dry.deletedRefs).toEqual([
      { entityType: 'integrations:integration_credentials', recordId: 'cred-1', organizationId: orgId },
      { entityType: 'integrations:integration_credentials', recordId: 'cred-2', organizationId: orgId },
    ])

    const applied = await handler.eraseSubject!(request, { dryRun: false })
    expect(applied.deleted).toBe(2)
    expect(nativeDelete).toHaveBeenCalledWith(IntegrationCredentials, {
      id: { $in: ['cred-1', 'cred-2'] },
      tenantId,
      userId,
    })
  })

  it('credentialsService.deleteForUser hard-deletes only explicit userId rows and fails closed when empty', async () => {
    const nativeDelete = jest.fn().mockResolvedValue(3)
    const service = createCredentialsService({ nativeDelete } as any)

    expect(await service.deleteForUser({ tenantId: '', userId })).toBe(0)
    expect(await service.deleteForUser({ tenantId, userId: '   ' })).toBe(0)
    expect(nativeDelete).not.toHaveBeenCalled()

    const count = await service.deleteForUser({ tenantId, userId })
    expect(count).toBe(3)
    expect(nativeDelete).toHaveBeenCalledWith(IntegrationCredentials, {
      tenantId,
      userId,
    })
  })

  it('cleans up per-user credentials via integrationCredentialsService on auth.user.deleted', async () => {
    expect(subscriberMetadata).toEqual({
      event: 'auth.user.deleted',
      persistent: true,
      id: 'integrations:user-deleted-cleanup',
    })

    const deleteForUser = jest.fn().mockResolvedValue(1)
    const ctx = {
      resolve: jest.fn((name: string) => {
        if (name === 'integrationCredentialsService') return { deleteForUser }
        throw new Error(`Unexpected resolve: ${name}`)
      }),
    }

    await userDeletedCleanup({ id: userId }, ctx)
    expect(deleteForUser).not.toHaveBeenCalled()

    await userDeletedCleanup({ id: userId, tenantId, organizationId: orgId }, ctx)
    expect(deleteForUser).toHaveBeenCalledWith({ tenantId, userId })
  })
})
