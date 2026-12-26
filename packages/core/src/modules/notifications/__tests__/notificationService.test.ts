import {
  Kysely,
  PostgresAdapter,
  PostgresQueryCompiler,
  PostgresIntrospector,
  DummyDriver,
} from 'kysely'
import { createNotificationService } from '../lib/notificationService'
import { register as registerNotificationDi } from '../di'
import { NOTIFICATION_EVENTS, NOTIFICATION_SSE_EVENTS } from '../lib/events'
import type { Notification } from '../data/entities'
import { getRecipientUserIdsForFeature } from '../lib/notificationRecipients'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asValue, createContainer, InjectionMode } from 'awilix'
// Read filters AND-compose the organization read scope with the in-app visibility gate: both
// fragments carry their own `$or`, so they cannot be spread into a single filter object.
import { inAppVisibleFilter } from '../lib/notificationVisibility'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'

jest.mock('../lib/notificationRecipients', () => ({
  getRecipientUserIdsForRole: jest.fn(),
  getRecipientUserIdsForFeature: jest.fn(),
  getScopedNotificationRecipientUserIds: jest.fn(),
  resolveNotificationRecipientScope: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn().mockResolvedValue(undefined),
}))

const baseNotificationInput = {
  type: 'system',
  title: 'Hello',
  recipientUserId: '2d4a4c33-9c4b-4e39-8e15-0a3cd9a7f432',
} as const

const baseCtx = {
  tenantId: '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e',
  organizationId: null,
  userId: '2d4a4c33-9c4b-4e39-8e15-0a3cd9a7f432',
}

const createCompileKysely = (): Kysely<any> =>
  new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance: Kysely<any>) => new PostgresIntrospector(instance),
    },
  })

const buildEm = () => {
  const em = {
    fork: jest.fn(),
    transactional: jest.fn(),
    create: jest.fn(),
    persist: jest.fn(),
    flush: jest.fn(),
    findOne: jest.fn(),
    findOneOrFail: jest.fn(),
    count: jest.fn(),
    find: jest.fn(),
    getKysely: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (cb: (tx: typeof em) => Promise<unknown>) => cb(em))
  em.persist.mockImplementation(() => ({ flush: em.flush }))
  em.getKysely.mockReturnValue({
    selectFrom: () => {
      const chain: any = {
        select: () => chain,
        where: () => chain,
        executeTakeFirst: async () => undefined,
        execute: async () => [],
      }
      return chain
    },
    updateTable: () => ({
      set: () => {
        const chain: any = {
          where: () => chain,
          executeTakeFirst: async () => ({ numUpdatedRows: BigInt(1) }),
        }
        return chain
      },
    }),
  })
  return em
}

describe('notification service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    const recipients = jest.requireMock('../lib/notificationRecipients') as {
      getScopedNotificationRecipientUserIds: jest.Mock
    }
    recipients.getScopedNotificationRecipientUserIds.mockImplementation(
      async (_db: unknown, _tenantId: string, _organizationId: string | null, recipientUserIds: string[]) => recipientUserIds,
    )
    const scopeMock = (jest.requireMock('../lib/notificationRecipients') as {
      resolveNotificationRecipientScope: jest.Mock
    }).resolveNotificationRecipientScope
    scopeMock.mockImplementation(async (...args: [unknown, string, string | null, string[]]) => {
      const scopedUserIds = await recipients.getScopedNotificationRecipientUserIds(...args)
      return { scopedUserIds, activeUserIds: scopedUserIds }
    })
  })

  it('rejects a notification whose recipient account is deactivated (#13980)', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const recipients = jest.requireMock('../lib/notificationRecipients') as {
      resolveNotificationRecipientScope: jest.Mock
    }
    recipients.resolveNotificationRecipientScope.mockResolvedValue({
      scopedUserIds: [baseNotificationInput.recipientUserId],
      activeUserIds: [],
    })
    em.create.mockImplementation((_entity, data: Notification) => ({ id: 'note-inactive', ...data }))

    const service = createNotificationService({ em, eventBus })

    await expect(service.create(baseNotificationInput, baseCtx)).rejects.toMatchObject({ status: 404 })
    expect(em.create).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('skips deactivated recipients in a batch without failing the active ones (#13980)', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const recipients = jest.requireMock('../lib/notificationRecipients') as {
      resolveNotificationRecipientScope: jest.Mock
    }
    recipients.resolveNotificationRecipientScope.mockResolvedValue({
      scopedUserIds: ['user-active', 'user-inactive'],
      activeUserIds: ['user-active'],
    })
    let counter = 0
    em.create.mockImplementation((_entity, data: Notification) => ({ id: `note-${++counter}`, ...data }))

    const service = createNotificationService({ em, eventBus })
    const { recipientUserId: _recipientUserId, ...content } = baseNotificationInput
    const created = await service.createBatch(
      { ...content, recipientUserIds: ['user-active', 'user-inactive'] },
      baseCtx,
    )

    expect(created.map((notification) => notification.recipientUserId)).toEqual(['user-active'])
    const createdEvents = jest.mocked(eventBus.emit).mock.calls
      .filter(([event]) => event === NOTIFICATION_EVENTS.CREATED)
      .map(([, payload]) => (payload as { recipientUserId: string }).recipientUserId)
    expect(createdEvents).toEqual(['user-active'])
  })

  it('creates a notification and emits event', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    em.create.mockImplementation((_entity, data: Notification) => ({
      id: 'note-1',
      ...data,
    }))

    const service = createNotificationService({ em, eventBus })

    const notification = await service.create(baseNotificationInput, baseCtx)

    expect(notification.id).toBe('note-1')
    expect(em.flush).toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_EVENTS.CREATED,
      expect.objectContaining({
        notificationId: notification.id,
        recipientUserId: baseNotificationInput.recipientUserId,
        tenantId: baseCtx.tenantId,
      })
    )
  })

  it('invalidates cached notification reads after creating a notification', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const container = { resolve: jest.fn() }

    em.create.mockImplementation((_entity, data: Notification) => ({
      id: 'note-cache',
      ...data,
    }))

    const service = createNotificationService({ em, eventBus, container })

    await service.create(baseNotificationInput, baseCtx)

    expect(invalidateCrudCache).toHaveBeenCalledWith(
      container,
      'notifications.notification',
      {
        id: undefined,
        tenantId: baseCtx.tenantId,
        organizationId: null,
      },
      baseCtx.tenantId,
      'created',
    )
  })

  it('creates a notification through the scoped DI service in CLASSIC injection mode', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.create.mockImplementation((_entity, data: Notification) => ({
      id: 'note-classic-di',
      ...data,
    }))
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      em: asValue(em),
      eventBus: asValue(eventBus),
      commandBus: asValue({ execute: jest.fn() }),
    })
    registerNotificationDi(container as unknown as AppContainer)

    const service = container.resolve<ReturnType<typeof createNotificationService>>('notificationService')
    const notification = await service.create(baseNotificationInput, baseCtx)

    expect(notification.id).toBe('note-classic-di')
    expect(em.fork).toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_EVENTS.CREATED,
      expect.objectContaining({ recipientUserId: baseNotificationInput.recipientUserId }),
    )
  })

  it('rejects a notification whose recipient is outside the caller scope', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const recipients = jest.requireMock('../lib/notificationRecipients') as {
      getScopedNotificationRecipientUserIds: jest.Mock
    }

    recipients.getScopedNotificationRecipientUserIds.mockResolvedValue([])
    em.create.mockImplementation((_entity, data: Notification) => ({ id: 'note-invalid', ...data }))

    const service = createNotificationService({ em, eventBus })

    await expect(service.create(baseNotificationInput, baseCtx)).rejects.toMatchObject({ status: 404 })
    expect(em.create).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('reuses grouped notification instead of creating duplicates', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const existing = {
      id: 'note-existing',
      recipientUserId: baseNotificationInput.recipientUserId,
      tenantId: baseCtx.tenantId,
      organizationId: null,
      type: 'system',
      groupKey: 'system:record:1',
      status: 'read',
      createdAt: new Date('2026-02-21T09:00:00.000Z'),
    } as Notification

    em.findOne.mockResolvedValue(existing)

    const service = createNotificationService({ em, eventBus })

    const notification = await service.create({
      ...baseNotificationInput,
      body: 'Updated body',
      groupKey: 'system:record:1',
    }, baseCtx)

    expect(notification.id).toBe('note-existing')
    expect(em.create).not.toHaveBeenCalled()
    expect(notification.status).toBe('unread')
    expect(notification.body).toBe('Updated body')
    expect(em.flush).toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_EVENTS.CREATED,
      expect.objectContaining({
        notificationId: 'note-existing',
      }),
    )
  })

  it('creates batch notifications and emits events for each', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    em.create.mockImplementation((_entity, data: Notification) => ({
      id: `note-${data.recipientUserId}`,
      ...data,
    }))

    const service = createNotificationService({ em, eventBus })

    const notifications = await service.createBatch(
      {
        type: 'system',
        title: 'Hello',
        recipientUserIds: ['e2c9ac54-ecdb-4d79-8d73-8328ca0f16f0', 'e2d9e79c-3f2f-4b8c-9455-6c19b671dc5c'],
      },
      baseCtx
    )

    expect(notifications).toHaveLength(2)
    expect(em.flush).toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledTimes(5)
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_SSE_EVENTS.BATCH_CREATED,
      expect.objectContaining({
        tenantId: baseCtx.tenantId,
        organizationId: baseCtx.organizationId,
        recipientUserIds: ['e2c9ac54-ecdb-4d79-8d73-8328ca0f16f0', 'e2d9e79c-3f2f-4b8c-9455-6c19b671dc5c'],
        count: 2,
      }),
    )
  })

  it('rejects an entire batch when any recipient is outside the caller scope', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const recipients = jest.requireMock('../lib/notificationRecipients') as {
      getScopedNotificationRecipientUserIds: jest.Mock
    }

    recipients.getScopedNotificationRecipientUserIds.mockResolvedValue([
      'e2c9ac54-ecdb-4d79-8d73-8328ca0f16f0',
    ])
    em.create.mockImplementation((_entity, data: Notification) => ({
      id: `note-${data.recipientUserId}`,
      ...data,
    }))

    const service = createNotificationService({ em, eventBus })

    await expect(service.createBatch(
      {
        type: 'system',
        title: 'Hello',
        recipientUserIds: ['e2c9ac54-ecdb-4d79-8d73-8328ca0f16f0', 'e2d9e79c-3f2f-4b8c-9455-6c19b671dc5c'],
      },
      baseCtx,
    )).rejects.toMatchObject({ status: 404 })
    expect(em.create).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('returns empty list when no recipients match feature', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createNotificationService({ em, eventBus })

    ;(getRecipientUserIdsForFeature as jest.Mock).mockResolvedValue([])

    const result = await service.createForFeature(
      {
        type: 'system',
        title: 'Hello',
        requiredFeature: 'notifications.view',
      },
      baseCtx
    )

    expect(result).toEqual([])
    expect(em.flush).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('invalidates cached reads after creating notifications for a feature', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const container = { resolve: jest.fn() }

    ;(getRecipientUserIdsForFeature as jest.Mock).mockResolvedValue([baseCtx.userId])
    em.create.mockImplementation((_entity, data: Notification) => ({
      id: 'note-feature-cache',
      ...data,
    }))

    const service = createNotificationService({ em, eventBus, container })
    await service.createForFeature(
      {
        type: 'system',
        title: 'Hello',
        requiredFeature: 'notifications.view',
      },
      baseCtx,
    )

    expect(invalidateCrudCache).toHaveBeenCalledWith(
      container,
      'notifications.notification',
      {
        id: undefined,
        tenantId: baseCtx.tenantId,
        organizationId: null,
      },
      baseCtx.tenantId,
      'created',
    )
  })

  it('marks a notification as read and emits event', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createNotificationService({ em, eventBus })

    const notification: Notification = {
      id: 'note-2',
      recipientUserId: baseCtx.userId ?? null,
      tenantId: baseCtx.tenantId,
      status: 'unread',
      readAt: null,
    } as Notification

    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(notification)

    const result = await service.markAsRead(notification.id, baseCtx)

    expect(result.status).toBe('read')
    expect(result.readAt).toBeInstanceOf(Date)
    expect(em.flush).toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_EVENTS.READ,
      expect.objectContaining({
        notificationId: notification.id,
        userId: baseCtx.userId,
        tenantId: baseCtx.tenantId,
      })
    )
  })

  it('maps scoped notification misses to a 404 error', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createNotificationService({ em, eventBus })

    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)

    await expect(service.markAsRead('missing-note', baseCtx)).rejects.toMatchObject({
      status: 404,
      body: { error: 'Notification not found' },
    })
    expect(em.flush).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  function mockBulkReadDatabase(em: ReturnType<typeof buildEm>) {
    const db = createCompileKysely()
    const executeQuery = jest.fn<Promise<{ rows: Array<{ id: string }> }>, [CompiledQuery]>()
    const executor = db.getExecutor() as unknown as { executeQuery: typeof executeQuery }
    executor.executeQuery = executeQuery
    em.getKysely.mockReturnValue(db)
    return executeQuery
  }

  it('counts and emits events only for rows each concurrent mark-all-read request updates', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const notifications = [
      {
        id: 'note-11',
        recipientUserId: baseCtx.userId,
        tenantId: baseCtx.tenantId,
        organizationId: 'org-1',
        status: 'read',
        readAt: new Date('2026-03-01T00:00:00Z'),
        createdAt: new Date('2026-02-28T00:00:00Z'),
        type: 'system',
        title: 'Hello',
      },
      {
        id: 'note-12',
        recipientUserId: baseCtx.userId,
        tenantId: baseCtx.tenantId,
        organizationId: 'org-1',
        status: 'read',
        readAt: new Date('2026-03-01T00:00:01Z'),
        createdAt: new Date('2026-02-28T00:00:01Z'),
        type: 'system',
        title: 'Hi again',
      },
    ] as Notification[]

    ;(findWithDecryption as jest.Mock).mockResolvedValue(notifications)

    const executeQuery = mockBulkReadDatabase(em)
    executeQuery
      .mockResolvedValueOnce({ rows: notifications.map(({ id }) => ({ id })) })
      .mockResolvedValueOnce({ rows: [] })
    const service = createNotificationService({ em, eventBus })
    const ctx = { ...baseCtx, organizationId: 'org-1' }

    await expect(Promise.all([service.markAllAsRead(ctx), service.markAllAsRead(ctx)])).resolves.toEqual([2, 0])

    expect(executeQuery).toHaveBeenCalledTimes(2)
    for (const [query] of executeQuery.mock.calls) {
      expect(query.sql).toBe(
        'update "notifications" set "status" = $1, "read_at" = now() ' +
        'where "recipient_user_id" = $2 and "tenant_id" = $3 and "status" = $4 ' +
        'and ("channels" is null or "channels" @> $5::jsonb) and "organization_id" = $6 returning "id"',
      )
      expect(query.parameters).toEqual(['read', ctx.userId, ctx.tenantId, 'unread', '["in_app"]', 'org-1'])
    }
    expect(findWithDecryption).toHaveBeenCalledTimes(1)
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      {
        id: { $in: ['note-11', 'note-12'] },
        tenantId: ctx.tenantId,
        recipientUserId: ctx.userId,
      },
      undefined,
      { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
    )
    expect(eventBus.emit).toHaveBeenCalledTimes(4)
    for (const note of notifications) {
      expect(eventBus.emit).toHaveBeenCalledWith(
        NOTIFICATION_EVENTS.READ,
        expect.objectContaining({ notificationId: note.id, userId: baseCtx.userId, tenantId: baseCtx.tenantId })
      )
      expect(eventBus.emit).toHaveBeenCalledWith(
        NOTIFICATION_SSE_EVENTS.CREATED,
        expect.objectContaining({
          tenantId: note.tenantId,
          organizationId: note.organizationId,
          recipientUserId: note.recipientUserId,
          notification: expect.objectContaining({ id: note.id, status: 'read' }),
        })
      )
    }
  })

  it.each([
    {
      label: 'an organization is selected (selected org plus its child organizations)',
      organizationId: 'org-1',
      organizationIds: ['org-1', 'org-1-child'],
      expectedSql: '("organization_id" in ($6, $7) or "organization_id" is null)',
      expectedParameters: ['org-1', 'org-1-child'],
    },
    {
      label: 'no single organization is selected and the visible organizations are restricted',
      organizationId: null,
      organizationIds: ['org-2', 'org-3'],
      expectedSql: '("organization_id" in ($6, $7) or "organization_id" is null)',
      expectedParameters: ['org-2', 'org-3'],
    },
    {
      label: 'the caller can see no organization at all',
      organizationId: null,
      organizationIds: [],
      expectedSql: '"organization_id" is null',
      expectedParameters: [],
    },
  ])('marks all as read in the same organization scope as the unread badge when $label', async ({
    organizationId,
    organizationIds,
    expectedSql,
    expectedParameters,
  }) => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const executeQuery = mockBulkReadDatabase(em).mockResolvedValue({ rows: [{ id: 'note-21' }] })
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])
    const service = createNotificationService({ em, eventBus })

    await expect(service.markAllAsRead({ ...baseCtx, organizationId, organizationIds })).resolves.toBe(1)

    expect(executeQuery).toHaveBeenCalledTimes(1)
    const [[query]] = executeQuery.mock.calls
    expect(query.sql).toContain(`and ${expectedSql} returning "id"`)
    expect(query.parameters).toEqual([
      'read', baseCtx.userId, baseCtx.tenantId, 'unread', '["in_app"]', ...expectedParameters,
    ])
  })

  it('counts unread notifications in the selected organization plus tenant-wide scope', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.count.mockResolvedValue(2)
    const service = createNotificationService({ em, eventBus })

    await expect(service.getUnreadCount({
      ...baseCtx,
      organizationId: 'org-1',
      organizationIds: ['org-1', 'org-1-child'],
    })).resolves.toBe(2)

    expect(em.count).toHaveBeenCalledWith(expect.anything(), {
      recipientUserId: baseCtx.userId,
      tenantId: baseCtx.tenantId,
      status: 'unread',
      $and: [
        {
          $or: [
            { organizationId: { $in: ['org-1', 'org-1-child'] } },
            { organizationId: null },
          ],
        },
        inAppVisibleFilter(),
      ],
    })
  })

  it('polls only tenant-wide notifications when no organization is accessible', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.find.mockResolvedValue([])
    em.count.mockResolvedValue(0)
    const service = createNotificationService({ em, eventBus })

    await service.getPollData({
      ...baseCtx,
      organizationId: null,
      organizationIds: [],
    })

    expect(em.find).toHaveBeenCalledWith(expect.anything(), {
      recipientUserId: baseCtx.userId,
      tenantId: baseCtx.tenantId,
      $and: [{ organizationId: null }, inAppVisibleFilter()],
    }, {
      orderBy: { createdAt: 'desc' },
      limit: 50,
    })
    expect(em.count).toHaveBeenCalledWith(expect.anything(), {
      recipientUserId: baseCtx.userId,
      tenantId: baseCtx.tenantId,
      status: 'unread',
      $and: [{ organizationId: null }, inAppVisibleFilter()],
    })
  })

  it('polls all tenant notifications for unrestricted all-organizations scope', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.find.mockResolvedValue([])
    em.count.mockResolvedValue(0)
    const service = createNotificationService({ em, eventBus })

    await service.getPollData({
      ...baseCtx,
      organizationId: null,
      organizationIds: null,
    })

    expect(em.find).toHaveBeenCalledWith(expect.anything(), {
      recipientUserId: baseCtx.userId,
      tenantId: baseCtx.tenantId,
      $and: [{}, inAppVisibleFilter()],
    }, {
      orderBy: { createdAt: 'desc' },
      limit: 50,
    })
    expect(em.count).toHaveBeenCalledWith(expect.anything(), {
      recipientUserId: baseCtx.userId,
      tenantId: baseCtx.tenantId,
      status: 'unread',
      $and: [{}, inAppVisibleFilter()],
    })
  })

  it('preserves tenant-wide reads for legacy callers that omit organizationIds', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.find.mockResolvedValue([])
    em.count.mockResolvedValue(0)
    const service = createNotificationService({ em, eventBus })

    await service.getPollData({
      ...baseCtx,
      organizationId: 'legacy-org-id-that-was-not-a-read-filter',
    })

    expect(em.find).toHaveBeenCalledWith(expect.anything(), {
      recipientUserId: baseCtx.userId,
      tenantId: baseCtx.tenantId,
      $and: [{}, inAppVisibleFilter()],
    }, {
      orderBy: { createdAt: 'desc' },
      limit: 50,
    })
    expect(em.count).toHaveBeenCalledWith(expect.anything(), {
      recipientUserId: baseCtx.userId,
      tenantId: baseCtx.tenantId,
      status: 'unread',
      $and: [{}, inAppVisibleFilter()],
    })
  })

  it('executes notification action via command bus', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const commandBus = { execute: jest.fn().mockResolvedValue({ result: { ok: true } }) }
    const container = { resolve: jest.fn() }
    const service = createNotificationService({ em, eventBus, commandBus, container })

    const notification: Notification = {
      id: 'note-3',
      recipientUserId: baseCtx.userId ?? null,
      tenantId: baseCtx.tenantId,
      status: 'unread',
      readAt: null,
      sourceEntityId: '1f9d8d1c-319f-48d4-b803-77665b6b2510',
      actionData: {
        actions: [
          {
            id: 'approve',
            label: 'Approve',
            commandId: 'sales.approve',
          },
        ],
        primaryActionId: 'approve',
      },
    } as Notification

    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(notification)

    const result = await service.executeAction(
      notification.id,
      { actionId: 'approve', payload: { note: 'ok' } },
      baseCtx
    )

    expect(commandBus.execute).toHaveBeenCalledWith(
      'sales.approve',
      expect.objectContaining({
        input: expect.objectContaining({
          id: notification.sourceEntityId,
          note: 'ok',
        }),
        metadata: expect.objectContaining({
          tenantId: baseCtx.tenantId,
          organizationId: baseCtx.organizationId,
          resourceKind: 'notifications',
        }),
      })
    )
    expect(result.result).toEqual({ ok: true })
    expect(notification.status).toBe('actioned')
    expect(notification.actionTaken).toBe('approve')
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_EVENTS.ACTIONED,
      expect.objectContaining({
        notificationId: notification.id,
        actionId: 'approve',
        userId: baseCtx.userId,
        tenantId: baseCtx.tenantId,
      })
    )
  })

  it('restores a dismissed notification whose action was executed as actioned', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createNotificationService({ em, eventBus })

    const actionedAt = new Date('2026-01-01T10:00:00.000Z')
    const readAt = new Date('2026-01-01T10:00:00.000Z')
    const notification: Notification = {
      id: 'note-restore-actioned',
      recipientUserId: baseCtx.userId ?? null,
      tenantId: baseCtx.tenantId,
      status: 'dismissed',
      readAt,
      actionedAt,
      actionTaken: 'approve',
      actionResult: { ok: true },
      dismissedAt: new Date('2026-01-01T10:05:00.000Z'),
    } as unknown as Notification

    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(notification)

    for (const requested of ['read', 'unread', undefined] as const) {
      notification.status = 'dismissed'
      notification.dismissedAt = new Date('2026-01-01T10:05:00.000Z')
      eventBus.emit.mockClear()

      await service.restoreDismissed(notification.id, requested, baseCtx)

      expect(notification.status).toBe('actioned')
      expect(notification.dismissedAt).toBeNull()
      expect(notification.readAt).toBe(readAt)
      expect(notification.actionedAt).toBe(actionedAt)
      expect(notification.actionTaken).toBe('approve')
      expect(eventBus.emit).toHaveBeenCalledWith(
        NOTIFICATION_EVENTS.RESTORED,
        expect.objectContaining({ notificationId: notification.id, status: 'actioned' }),
      )
    }
  })

  it('restores a dismissed notification with no executed action to the requested status', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createNotificationService({ em, eventBus })

    const notification: Notification = {
      id: 'note-restore-plain',
      recipientUserId: baseCtx.userId ?? null,
      tenantId: baseCtx.tenantId,
      status: 'dismissed',
      readAt: new Date('2026-01-01T10:00:00.000Z'),
      actionedAt: null,
      actionTaken: null,
      dismissedAt: new Date('2026-01-01T10:05:00.000Z'),
    } as Notification

    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(notification)

    await service.restoreDismissed(notification.id, 'unread', baseCtx)
    expect(notification.status).toBe('unread')
    expect(notification.readAt).toBeNull()
    expect(notification.dismissedAt).toBeNull()

    notification.status = 'dismissed'
    await service.restoreDismissed(notification.id, undefined, baseCtx)
    expect(notification.status).toBe('read')
    expect(notification.readAt).toBeInstanceOf(Date)
    expect(eventBus.emit).toHaveBeenLastCalledWith(
      NOTIFICATION_EVENTS.RESTORED,
      expect.objectContaining({ notificationId: notification.id, status: 'read' }),
    )
  })

  it('rejects an already-actioned notification without dispatching the command', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const commandBus = { execute: jest.fn().mockResolvedValue({ result: { ok: true } }) }
    const container = { resolve: jest.fn() }
    const service = createNotificationService({ em, eventBus, commandBus, container })

    const notification: Notification = {
      id: 'note-actioned',
      recipientUserId: baseCtx.userId ?? null,
      tenantId: baseCtx.tenantId,
      status: 'actioned',
      readAt: new Date(),
      sourceEntityId: '1f9d8d1c-319f-48d4-b803-77665b6b2510',
      actionData: {
        actions: [{ id: 'approve', label: 'Approve', commandId: 'sales.approve' }],
        primaryActionId: 'approve',
      },
    } as Notification

    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(notification)

    await expect(
      service.executeAction(notification.id, { actionId: 'approve', payload: {} }, baseCtx)
    ).rejects.toMatchObject({ status: 409 })

    notification.status = 'dismissed'
    notification.actionedAt = new Date()
    await expect(service.executeAction(notification.id, { actionId: 'approve', payload: {} }, baseCtx))
      .rejects.toMatchObject({ status: 409 })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('releases the claim when the dispatched command fails so the action can be retried', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const commandError = new Error('command exploded')
    const commandBus = { execute: jest.fn().mockRejectedValue(commandError) }
    const container = { resolve: jest.fn() }

    // Capture every UPDATE ... SET payload so we can assert the claim is rolled back.
    const setPayloads: Array<Record<string, unknown>> = []
    em.getKysely.mockReturnValue({
      selectFrom: () => ({
        select: () => ({
          where: () => ({ executeTakeFirst: async () => undefined, execute: async () => [] }),
        }),
      }),
      updateTable: () => ({
        set: (payload: Record<string, unknown>) => {
          setPayloads.push(payload)
          const chain: any = {
            where: () => chain,
            executeTakeFirst: async () => ({ numUpdatedRows: BigInt(1) }),
          }
          return chain
        },
      }),
    })

    const service = createNotificationService({ em, eventBus, commandBus, container })

    const notification: Notification = {
      id: 'note-retry',
      recipientUserId: baseCtx.userId ?? null,
      tenantId: baseCtx.tenantId,
      status: 'unread',
      readAt: null,
      actionedAt: null,
      actionTaken: null,
      sourceEntityId: '1f9d8d1c-319f-48d4-b803-77665b6b2510',
      actionData: {
        actions: [{ id: 'approve', label: 'Approve', commandId: 'sales.approve' }],
        primaryActionId: 'approve',
      },
    } as Notification

    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(notification)

    await expect(
      service.executeAction(notification.id, { actionId: 'approve', payload: {} }, baseCtx)
    ).rejects.toBe(commandError)

    // First UPDATE claims the notification; the second releases it back to its
    // prior, retryable state instead of leaving it locked as `actioned`.
    expect(setPayloads).toHaveLength(2)
    expect(setPayloads[0]).toMatchObject({ status: 'actioned', action_taken: 'approve' })
    expect(setPayloads[1]).toMatchObject({ status: expect.objectContaining({ toOperationNode: expect.any(Function) }), actioned_at: null, action_taken: null })

    // The failed action did not persist an actioned state or emit the actioned event.
    expect(em.flush).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalledWith(NOTIFICATION_EVENTS.ACTIONED, expect.anything())
  })

  it('executes the target command at most once for duplicate concurrent requests', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const commandBus = { execute: jest.fn().mockResolvedValue({ result: { ok: true } }) }
    const container = { resolve: jest.fn() }

    // Both requests load the notification before either has actioned it, so the
    // in-memory status guard cannot stop the race — only the atomic DB claim can.
    const buildPending = (): Notification => ({
      id: 'note-race',
      recipientUserId: baseCtx.userId ?? null,
      tenantId: baseCtx.tenantId,
      status: 'unread',
      readAt: null,
      sourceEntityId: '1f9d8d1c-319f-48d4-b803-77665b6b2510',
      actionData: {
        actions: [{ id: 'approve', label: 'Approve', commandId: 'sales.approve' }],
        primaryActionId: 'approve',
      },
    } as Notification)
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async () => buildPending())

    // Atomic claim: the first conditional UPDATE wins (1 row), the second loses (0 rows).
    let claims = 0
    em.getKysely.mockReturnValue({
      selectFrom: () => ({
        select: () => ({
          where: () => ({ executeTakeFirst: async () => undefined, execute: async () => [] }),
        }),
      }),
      updateTable: () => ({
        set: () => {
          const chain: any = {
            where: () => chain,
            executeTakeFirst: async () => ({ numUpdatedRows: BigInt(claims++ === 0 ? 1 : 0) }),
          }
          return chain
        },
      }),
    })

    const service = createNotificationService({ em, eventBus, commandBus, container })
    const input = { actionId: 'approve', payload: {} }

    const outcomes = await Promise.allSettled([
      service.executeAction('note-race', input, baseCtx),
      service.executeAction('note-race', input, baseCtx),
    ])

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled')
    const rejected = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[]
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toMatchObject({ status: 409 })
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })
})
