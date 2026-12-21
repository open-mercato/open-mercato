import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { PushNotificationDelivery } from '../../data/entities'
import { privacy } from '../../privacy'
import userDeletedCleanup, { metadata as subscriberMetadata } from '../../subscribers/user-deleted-cleanup'
import { createPushNotificationsPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('pushNotificationsPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const userId = '00000000-0000-4000-8000-000000000010'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares a valid privacy module declaration', () => {
    const validated = validatePrivacyDeclaration('push_notifications', privacy)
    expect(validated.dataClasses[0]?.id).toBe('push_notifications.deliveries')
    expect(validated.dataClasses[0]?.tables).toEqual(['push_notification_deliveries'])
  })

  it('exports delivery records without tokens or provider responses', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'deliv-1',
        tenantId,
        organizationId: orgId,
        notificationId: 'notif-1',
        notificationTypeId: 'sales.order.created',
        userDeviceId: 'dev-1',
        userId,
        provider: 'fcm',
        tokenSnapshot: 'abcd1234-secret-suffix',
        silent: false,
        status: 'sent',
        attempts: 1,
        lastError: null,
        payload: { title: 'Order created' },
        providerResponse: { rawTokenReceipt: 'secret-provider-receipt' },
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        sentAt: new Date('2026-12-01T10:00:01.000Z'),
        nextRetryAt: null,
        updatedAt: new Date('2026-12-01T10:00:01.000Z'),
      },
    ])

    const handler = createPushNotificationsPrivacyHandler({} as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const count = await handler.countSubject!(request)
    expect(count).toEqual({
      sections: [{ key: 'push_notification_deliveries', records: 1 }],
      files: 0,
    })

    const exported = await handler.exportSubject(request)
    const serialized = JSON.stringify(exported)
    expect(serialized).not.toContain('abcd1234-secret-suffix')
    expect(serialized).not.toContain('tokenSnapshot')
    expect(serialized).not.toContain('secret-provider-receipt')
    expect(serialized).not.toContain('providerResponse')
    expect(exported.sections[0]?.records[0]).toMatchObject({
      id: 'deliv-1',
      provider: 'fcm',
      status: 'sent',
      payload: { title: 'Order created' },
    })
  })

  it('supports dryRun and deletes scoped deliveries on erase', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: 'deliv-1', tenantId, organizationId: null, userId },
    ])
    const nativeDelete = jest.fn().mockResolvedValue(1)
    const handler = createPushNotificationsPrivacyHandler({ nativeDelete } as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const dry = await handler.eraseSubject!(request, { dryRun: true })
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(dry.deleted).toBe(1)
    expect(dry.deletedRefs).toEqual([
      {
        entityType: 'push_notifications:push_notification_delivery',
        recordId: 'deliv-1',
        organizationId: null,
      },
    ])
    expect(dry.tableBreakdown).toEqual([
      { table: 'push_notification_deliveries', action: 'delete', count: 1 },
    ])

    const applied = await handler.eraseSubject!(request, { dryRun: false })
    expect(applied.deleted).toBe(1)
    expect(nativeDelete).toHaveBeenCalledWith(PushNotificationDelivery, {
      id: { $in: ['deliv-1'] },
      tenantId,
    })
  })

  it('cleans up deliveries on auth.user.deleted and fails closed when invalid', async () => {
    expect(subscriberMetadata).toEqual({
      event: 'auth.user.deleted',
      persistent: true,
      id: 'push_notifications:user-deleted-cleanup',
    })

    const nativeDelete = jest.fn().mockResolvedValue(1)
    const em = { fork: jest.fn(() => ({ nativeDelete })) }
    const ctx = { resolve: jest.fn(() => em) }

    await userDeletedCleanup({ id: userId }, ctx)
    expect(em.fork).not.toHaveBeenCalled()

    findWithDecryptionMock.mockResolvedValue([{ id: 'deliv-1', organizationId: orgId }])
    await userDeletedCleanup({ userId, tenantId }, ctx)
    expect(nativeDelete).toHaveBeenCalledWith(PushNotificationDelivery, {
      id: { $in: ['deliv-1'] },
      tenantId,
    })
  })
})
