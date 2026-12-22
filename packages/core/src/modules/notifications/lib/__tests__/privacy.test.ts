import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { Notification, NotificationPreference } from '../../data/entities'
import { privacy } from '../../privacy'
import userDeletedCleanup, { metadata as subscriberMetadata } from '../../subscribers/user-deleted-cleanup'
import { createNotificationsPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('notificationsPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const userId = '00000000-0000-4000-8000-000000000010'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares a valid privacy module declaration', () => {
    const validated = validatePrivacyDeclaration('notifications', privacy)
    expect(validated.dataClasses[0]?.id).toBe('notifications.user_notifications')
    expect(validated.dataClasses[0]?.tables).toEqual(['notifications', 'notification_preferences'])
    expect(Object.keys(validated.exemptTables ?? {}).sort()).toEqual([
      'notification_type_overrides',
      'notification_types',
    ])
  })

  it('counts and exports user notifications and preferences within tenant and org scope', async () => {
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === Notification) {
        return [
          {
            id: 'notif-1',
            recipientUserId: userId,
            type: 'sales.order.created',
            title: 'Order created',
            body: 'Order #123 created',
            titleVariables: { order: '123' },
            severity: 'info',
            status: 'unread',
            tenantId,
            organizationId: orgId,
            createdAt: new Date('2026-12-01T10:00:00.000Z'),
          },
          {
            id: 'notif-2',
            recipientUserId: userId,
            type: 'system.welcome',
            title: 'Welcome',
            severity: 'info',
            status: 'read',
            tenantId,
            organizationId: null,
            createdAt: new Date('2026-12-02T10:00:00.000Z'),
          },
        ]
      }
      if (entity === NotificationPreference) {
        return [
          {
            id: 'pref-1',
            tenantId,
            userId,
            notificationTypeId: 'sales.order.created',
            channel: 'push',
            enabled: false,
            createdAt: new Date('2026-12-01T09:00:00.000Z'),
            updatedAt: new Date('2026-12-01T09:00:00.000Z'),
          },
        ]
      }
      return []
    })

    const handler = createNotificationsPrivacyHandler({} as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const count = await handler.countSubject!(request)
    expect(count).toEqual({
      sections: [
        { key: 'notifications', records: 2 },
        { key: 'notification_preferences', records: 1 },
      ],
      files: 0,
    })

    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      Notification,
      {
        recipientUserId: userId,
        tenantId,
        $or: [{ organizationId: orgId }, { organizationId: null }],
      },
      expect.anything(),
      { tenantId, organizationId: orgId },
    )

    const exported = await handler.exportSubject(request)
    expect(exported.sections.map((s) => s.key)).toEqual(['notifications', 'notification_preferences'])
    expect(exported.sections[0]?.records[0]).toMatchObject({
      id: 'notif-1',
      title: 'Order created',
      body: 'Order #123 created',
      organizationId: orgId,
    })
    expect(exported.sections[1]?.records[0]).toMatchObject({
      id: 'pref-1',
      notificationTypeId: 'sales.order.created',
      channel: 'push',
      enabled: false,
    })
  })

  it('supports dryRun and hard-deletes notifications and preferences on erase', async () => {
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === Notification) {
        return [{ id: 'notif-1', recipientUserId: userId, tenantId, organizationId: orgId }]
      }
      if (entity === NotificationPreference) {
        return [{ id: 'pref-1', userId, tenantId }]
      }
      return []
    })

    const nativeDelete = jest.fn().mockResolvedValue(1)
    const em = { nativeDelete } as any
    const handler = createNotificationsPrivacyHandler(em)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    }

    const dry = await handler.eraseSubject!(request, { dryRun: true })
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(dry.deleted).toBe(2)
    expect(dry.anonymized).toBe(0)
    expect(dry.retained).toEqual([])
    expect(dry.filesToDelete).toEqual([])
    expect(dry.blockers).toEqual([])
    expect(dry.deletedRefs).toEqual([
      { entityType: 'notifications:notification', recordId: 'notif-1', organizationId: orgId },
      { entityType: 'notifications:notification_preference', recordId: 'pref-1', organizationId: null },
    ])
    expect(dry.tableBreakdown).toEqual([
      { table: 'notifications', action: 'delete', count: 1 },
      { table: 'notification_preferences', action: 'delete', count: 1 },
    ])

    const applied = await handler.eraseSubject!(request, { dryRun: false })
    expect(applied.deleted).toBe(2)
    expect(nativeDelete).toHaveBeenCalledWith(Notification, { id: { $in: ['notif-1'] }, tenantId })
    expect(nativeDelete).toHaveBeenCalledWith(NotificationPreference, { id: { $in: ['pref-1'] }, tenantId })
  })

  it('declares customer portal users as subjects of the notifications data class', () => {
    expect(privacy.dataClasses?.[0]).toMatchObject({
      subjectKinds: ['auth:user', 'customer_accounts:user'],
      identifierKinds: ['user_id', 'portal_user_id'],
    })
  })

  it('counts, exports and erases portal bell entries of a customer user', async () => {
    findWithDecryptionMock.mockImplementation(async (_em, entity) =>
      entity === Notification
        ? [{ id: 'notif-1', recipientUserId: userId, titleVariables: { guest: 'Ada' }, tenantId, organizationId: orgId }]
        : [],
    )
    const nativeDelete = jest.fn().mockResolvedValue(1)
    const handler = createNotificationsPrivacyHandler({ nativeDelete } as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'customer_accounts:user', id: userId },
      lookup: {},
    }

    expect(await handler.countSubject!(request)).toEqual({ sections: [{ key: 'notifications', records: 1 }], files: 0 })
    const exported = await handler.exportSubject(request)
    expect(exported.sections).toEqual([
      { key: 'notifications', records: [expect.objectContaining({ id: 'notif-1', titleVariables: { guest: 'Ada' } })] },
    ])
    const erased = await handler.eraseSubject!(request, { dryRun: false })
    expect(erased.deletedRefs).toEqual([
      { entityType: 'notifications:notification', recordId: 'notif-1', organizationId: orgId },
    ])
    expect(nativeDelete).toHaveBeenCalledWith(Notification, { id: { $in: ['notif-1'] }, tenantId })
  })

  it('ignores non-matching subject kinds without querying', async () => {
    const handler = createNotificationsPrivacyHandler({} as any)
    const res = await handler.eraseSubject!(
      { scope: { tenantId }, subject: { kind: 'customers:person', id: userId }, lookup: {} },
      { dryRun: false },
    )
    expect(res.deleted).toBe(0)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('cleans up notifications on auth.user.deleted and fails closed when payload is incomplete', async () => {
    expect(subscriberMetadata).toEqual({
      event: 'auth.user.deleted',
      persistent: true,
      id: 'notifications:user-deleted-cleanup',
    })

    const nativeDelete = jest.fn().mockResolvedValue(1)
    const forkedEm = { nativeDelete }
    const em = { fork: jest.fn(() => forkedEm) }
    const ctx = { resolve: jest.fn(() => em) }

    await userDeletedCleanup({ id: userId }, ctx)
    await userDeletedCleanup({ tenantId }, ctx)
    expect(em.fork).not.toHaveBeenCalled()

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === Notification) return [{ id: 'notif-1', organizationId: null }]
      if (entity === NotificationPreference) return [{ id: 'pref-1' }]
      return []
    })

    await userDeletedCleanup({ id: userId, tenantId, organizationId: orgId }, ctx)
    expect(em.fork).toHaveBeenCalledTimes(1)
    expect(nativeDelete).toHaveBeenCalledWith(Notification, { id: { $in: ['notif-1'] }, tenantId })
    expect(nativeDelete).toHaveBeenCalledWith(NotificationPreference, { id: { $in: ['pref-1'] }, tenantId })
  })
})
