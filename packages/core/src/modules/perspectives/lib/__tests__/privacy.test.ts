import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { Perspective } from '../../data/entities'
import { privacy } from '../../privacy'
import userDeletedCleanup, { metadata as subscriberMetadata } from '../../subscribers/user-deleted-cleanup'
import { createPerspectivesPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('perspectivesPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const userId = '00000000-0000-4000-8000-000000000010'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares a valid privacy module declaration with role_perspectives exempt', () => {
    const validated = validatePrivacyDeclaration('perspectives', privacy)
    expect(validated.dataClasses[0]?.id).toBe('perspectives.user_perspectives')
    expect(validated.dataClasses[0]?.tables).toEqual(['perspectives'])
    expect(Object.keys(validated.exemptTables ?? {})).toEqual(['role_perspectives'])
  })

  it('counts and exports user perspectives within tenant and org scope', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'persp-1',
        userId,
        tenantId,
        organizationId: orgId,
        tableId: 'customers.people',
        name: 'My VIPs',
        settingsJson: { columns: ['name', 'email'] },
        isDefault: true,
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: null,
        deletedAt: null,
      },
    ])

    const handler = createPerspectivesPrivacyHandler({} as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const count = await handler.countSubject!(request)
    expect(count).toEqual({ sections: [{ key: 'perspectives', records: 1 }], files: 0 })

    const exported = await handler.exportSubject(request)
    expect(exported.sections[0]?.records[0]).toMatchObject({
      id: 'persp-1',
      tableId: 'customers.people',
      name: 'My VIPs',
      isDefault: true,
      organizationId: orgId,
    })
  })

  it('supports dryRun and deletes user perspectives on erase', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: 'persp-1', userId, tenantId, organizationId: null },
    ])
    const nativeDelete = jest.fn().mockResolvedValue(1)
    const handler = createPerspectivesPrivacyHandler({ nativeDelete } as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const dry = await handler.eraseSubject!(request, { dryRun: true })
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(dry.deleted).toBe(1)
    expect(dry.deletedRefs).toEqual([
      { entityType: 'perspectives:perspective', recordId: 'persp-1', organizationId: null },
    ])
    expect(dry.tableBreakdown).toEqual([
      { table: 'perspectives', action: 'delete', count: 1 },
    ])

    const applied = await handler.eraseSubject!(request, { dryRun: false })
    expect(applied.deleted).toBe(1)
    expect(nativeDelete).toHaveBeenCalledWith(Perspective, {
      id: { $in: ['persp-1'] },
      tenantId,
    })
  })

  it('cleans up perspectives on auth.user.deleted and fails closed when invalid', async () => {
    expect(subscriberMetadata).toEqual({
      event: 'auth.user.deleted',
      persistent: true,
      id: 'perspectives:user-deleted-cleanup',
    })

    const nativeDelete = jest.fn().mockResolvedValue(1)
    const em = { fork: jest.fn(() => ({ nativeDelete })) }
    const ctx = { resolve: jest.fn(() => em) }

    await userDeletedCleanup({ tenantId }, ctx)
    expect(em.fork).not.toHaveBeenCalled()

    findWithDecryptionMock.mockResolvedValue([{ id: 'persp-1', organizationId: orgId }])
    await userDeletedCleanup({ id: userId, tenantId }, ctx)
    expect(nativeDelete).toHaveBeenCalledWith(Perspective, {
      id: { $in: ['persp-1'] },
      tenantId,
    })
  })
})
