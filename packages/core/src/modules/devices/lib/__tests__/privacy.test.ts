import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { UserDevice } from '../../data/entities'
import { privacy } from '../../privacy'
import userDeletedCleanup, { metadata as subscriberMetadata } from '../../subscribers/user-deleted-cleanup'
import { createDevicesPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('devicesPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const userId = '00000000-0000-4000-8000-000000000010'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares a valid privacy module declaration', () => {
    const validated = validatePrivacyDeclaration('devices', privacy)
    expect(validated.dataClasses[0]?.id).toBe('devices.user_devices')
    expect(validated.dataClasses[0]?.tables).toEqual(['user_devices'])
  })

  it('exports platform, versions, and dates only — never pushToken', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'dev-1',
        tenantId,
        organizationId: orgId,
        userId,
        deviceId: 'iphone-15',
        platform: 'ios',
        clientAppVersion: '1.2.3',
        osVersion: '18.1',
        locale: 'en-US',
        pushProvider: 'apns',
        pushToken: 'super-secret-push-token-value',
        pushTokenUpdatedAt: new Date('2026-12-01T10:00:00.000Z'),
        lastSeenAt: new Date('2026-12-02T10:00:00.000Z'),
        createdAt: new Date('2026-11-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-02T10:00:00.000Z'),
        deletedAt: null,
      },
    ])

    const handler = createDevicesPrivacyHandler({} as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const count = await handler.countSubject!(request)
    expect(count).toEqual({ sections: [{ key: 'user_devices', records: 1 }], files: 0 })

    const exported = await handler.exportSubject(request)
    const serialized = JSON.stringify(exported)
    expect(serialized).not.toContain('super-secret-push-token-value')
    expect(serialized).not.toContain('"pushToken"')
    expect(exported.sections[0]?.records[0]).toMatchObject({
      id: 'dev-1',
      platform: 'ios',
      clientAppVersion: '1.2.3',
      osVersion: '18.1',
      organizationId: orgId,
    })
  })

  it('supports dryRun and deletes user devices on erase', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: 'dev-1', tenantId, organizationId: orgId, userId },
    ])
    const nativeDelete = jest.fn().mockResolvedValue(1)
    const handler = createDevicesPrivacyHandler({ nativeDelete } as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const dry = await handler.eraseSubject!(request, { dryRun: true })
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(dry.deleted).toBe(1)
    expect(dry.deletedRefs).toEqual([
      { entityType: 'devices:user_device', recordId: 'dev-1', organizationId: orgId },
    ])
    expect(dry.tableBreakdown).toEqual([
      { table: 'user_devices', action: 'delete', count: 1 },
    ])

    const applied = await handler.eraseSubject!(request, { dryRun: false })
    expect(applied.deleted).toBe(1)
    expect(nativeDelete).toHaveBeenCalledWith(UserDevice, {
      id: { $in: ['dev-1'] },
      tenantId,
    })
  })

  it('cleans up devices on auth.user.deleted and fails closed when invalid', async () => {
    expect(subscriberMetadata).toEqual({
      event: 'auth.user.deleted',
      persistent: true,
      id: 'devices:user-deleted-cleanup',
    })

    const nativeDelete = jest.fn().mockResolvedValue(1)
    const em = { fork: jest.fn(() => ({ nativeDelete })) }
    const ctx = { resolve: jest.fn(() => em) }

    await userDeletedCleanup({}, ctx)
    expect(em.fork).not.toHaveBeenCalled()

    findWithDecryptionMock.mockResolvedValue([{ id: 'dev-1', organizationId: null }])
    await userDeletedCleanup({ id: userId, tenantId }, ctx)
    expect(nativeDelete).toHaveBeenCalledWith(UserDevice, {
      id: { $in: ['dev-1'] },
      tenantId,
    })
  })
})
