import * as deliveryStrategies from '../lib/deliveryStrategies'
import { NotificationPreference } from '../data/entities'
import {
  Kysely,
  PostgresAdapter,
  PostgresQueryCompiler,
  PostgresIntrospector,
  DummyDriver,
  type CompiledQuery,
} from 'kysely'
import { createNotificationService } from '../lib/notificationService'
import { register as registerNotificationDi } from '../di'
import { NOTIFICATION_EVENTS, NOTIFICATION_SSE_EVENTS } from '../lib/events'
import { NotificationPreference, type Notification } from '../data/entities'
import {
  getRecipientUserIdsForFeature,
  getScopedNotificationRecipientUserIds,
} from '../lib/notificationRecipients'
import * as deliveryStrategies from '../lib/deliveryStrategies'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asValue, createContainer, InjectionMode } from 'awilix'
// Read filters AND-compose the organization read scope with the in-app visibility gate: both
// fragments carry their own `$or`, so they cannot be spread into a single filter object.
import { inAppVisibleFilter } from '../lib/notificationVisibility'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { registerNotificationTypes } from '../lib/notification-type-registry'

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

const approvalType = {
  type: 'tests.sales.approval',
  module: 'tests',
  titleKey: 'tests.sales.approval.title',
  icon: 'bell',
  severity: 'info' as const,
  actions: [{ id: 'approve', labelKey: 'tests.sales.approval.approve', commandId: 'sales.approve', mutationGuard: { resourceKind: 'sales.order' } }],
}

const baseCtx = {
  tenantId: '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e',
  organizationId: null,
  userId: '2d4a4c33-9c4b-4e39-8e15-0a3cd9a7f432',
}
const actionCtx = { ...baseCtx, organizationIds: null }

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

const buildDeduplicatedBatchHarness = () => {
  const em = buildEm()
  const transaction = buildEm()
  const db = createCompileKysely()
  const steps: string[] = []
  const queries: CompiledQuery[] = []
  let transactionActive = false
  const executeQuery = jest.fn(async (query: CompiledQuery) => {
    expect(transactionActive).toBe(true)
    queries.push(query)
    steps.push('lock')
    return { rows: [] }
  })
  const executor = db.getExecutor() as unknown as {
    executeQuery: (query: CompiledQuery) => Promise<{ rows: unknown[] }>
  }
  executor.executeQuery = executeQuery
  transaction.getKysely.mockReturnValue(db)
  transaction.findOne.mockImplementation(async () => {
    expect(transactionActive).toBe(true)
    steps.push('lookup')
    return null
  })
  transaction.create.mockImplementation((_entity, data: Notification) => {
    expect(transactionActive).toBe(true)
    steps.push('create')
    return {
      id: `note-${data.recipientUserId}`,
      createdAt: new Date('2026-10-18T10:00:00.000Z'),
      ...data,
    }
  })
  transaction.flush.mockImplementation(async () => {
    expect(transactionActive).toBe(true)
    steps.push('flush')
  })
  em.transactional.mockImplementation(async (callback: (tx: typeof transaction) => Promise<unknown>) => {
    transactionActive = true
    steps.push('begin')
    try {
      const result = await callback(transaction)
      steps.push('commit')
      return result
    } finally {
      transactionActive = false
    }
  })
  const eventBus = { emit: jest.fn(async () => { steps.push('emit') }) }
  const container = { resolve: jest.fn() }
  const service = createNotificationService({ em, eventBus, container })
  return { em, transaction, queries, steps, executeQuery, eventBus, service }
}

describe('notification service', () => {
  beforeAll(() => {
    registerNotificationTypes([approvalType])
  })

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

  it.each([100, 1001])('batches preference lookups for %i recipients and preserves individual opt-outs', async (size) => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const recipientUserIds = Array.from({ length: size }, (_, index) => `user-${index}`)
    const strategies = jest.spyOn(deliveryStrategies, 'getNotificationDeliveryStrategies').mockReturnValue(
      ['in_app', 'email', 'push'].map((id) => ({ id, priority: 0, deliver: jest.fn() })),
    )
    em.find.mockResolvedValueOnce([{ userId: 'user-0', channel: 'email', enabled: false }]).mockResolvedValue([])
    em.create.mockImplementation((_entity, data: Notification) => ({ ...data, id: data.recipientUserId }))
    try {
      const service = createNotificationService({ em, eventBus })
      const rows = await service.createBatch({ type: 'test.broadcast', title: 'Broadcast', recipientUserIds }, baseCtx)
      expect(em.find).toHaveBeenCalledTimes(Math.ceil(size / 1000))
      expect(em.find).toHaveBeenCalledWith(NotificationPreference, {
        tenantId: baseCtx.tenantId,
        notificationTypeId: 'test.broadcast',
        userId: { $in: recipientUserIds.slice(0, 1000) },
      })
      expect(rows[0].channels).toEqual(['in_app', 'push'])
      expect(rows[size - 1].channels).toEqual(['in_app', 'email', 'push'])
    } finally {
      strategies.mockRestore()
    }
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
      }),
      { persistent: true, tenantId: null, organizationId: null }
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
      { persistent: true, tenantId: null, organizationId: null },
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
      data: { record: 'current' },
      pushOptions: { badge: 2 },
      groupKey: 'system:record:1',
    }, baseCtx)

    expect(notification.id).toBe('note-existing')
    expect(em.create).not.toHaveBeenCalled()
    expect(notification.status).toBe('unread')
    expect(notification.body).toBe('Updated body')
    expect(notification.data).toEqual({ record: 'current' })
    expect(notification.pushOptions).toEqual({ badge: 2 })
    await service.create({ ...baseNotificationInput, groupKey: 'system:record:1' }, baseCtx)
    expect(notification.data).toBeNull()
    expect(notification.pushOptions).toBeNull()
    expect(em.flush).toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_EVENTS.CREATED,
      expect.objectContaining({
        notificationId: 'note-existing',
        refreshed: true,
      }),
      { persistent: true, tenantId: null, organizationId: null },
    )
  })

  it('marks only the existing recipient notification as refreshed in a grouped batch', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const existing = {
      id: 'note-existing',
      recipientUserId: baseCtx.userId,
      tenantId: baseCtx.tenantId,
      organizationId: null,
      type: 'system',
      status: 'unread',
    } as Notification
    const newRecipientId = 'e2d9e79c-3f2f-4b8c-9455-6c19b671dc5c'
    em.findOne.mockImplementation(async (_entity, where) => (
      where.recipientUserId === existing.recipientUserId ? existing : null
    ))
    em.create.mockImplementation((_entity, data: Notification) => ({ id: 'note-new', ...data }))

    const service = createNotificationService({ em, eventBus })
    await service.createBatch({
      type: 'system',
      title: 'Updated notification',
      groupKey: 'system:record:1',
      recipientUserIds: [existing.recipientUserId, newRecipientId],
    }, baseCtx)

    const deliveries = eventBus.emit.mock.calls
      .filter(([event]) => event === NOTIFICATION_EVENTS.CREATED)
      .map(([, payload]) => payload)
    expect(deliveries).toEqual([
      expect.objectContaining({ notificationId: existing.id, refreshed: true }),
      expect.objectContaining({ notificationId: 'note-new' }),
    ])
    expect(deliveries[1]).not.toHaveProperty('refreshed')
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_SSE_EVENTS.BATCH_CREATED,
      expect.objectContaining({ recipientUserIds: [existing.recipientUserId, newRecipientId] }),
      undefined,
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
      undefined,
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

  it('locks a deduplicated group before looking it up and creating it in the same transaction', async () => {
    const { em, transaction, queries, steps, eventBus, service } = buildDeduplicatedBatchHarness()
    const ctx = { ...baseCtx, organizationId: '05676ba5-0730-420a-b035-1855bd4484bc' }
    const groupKey = 'system:daily:2026-10-18'

    const result = await service.createBatch({
      type: 'system',
      title: 'Hello',
      recipientUserIds: [baseCtx.userId],
      groupKey,
    }, ctx, { skipExistingGroup: true })

    expect(result.map((notification) => notification.id)).toEqual([`note-${baseCtx.userId}`])
    expect(queries[0].sql).toBe('select pg_advisory_xact_lock(hashtext($1))')
    expect(queries[0].parameters).toEqual([
      `notifications:${ctx.tenantId}:${ctx.organizationId}:${ctx.userId}:system:${groupKey}`,
    ])
    expect(steps.slice(0, 3)).toEqual(['begin', 'lock', 'lookup'])
    expect(steps.indexOf('lookup')).toBeLessThan(steps.indexOf('create'))
    expect(steps.indexOf('create')).toBeLessThan(steps.indexOf('flush'))
    expect(steps.indexOf('flush')).toBeLessThan(steps.indexOf('commit'))
    expect(steps.indexOf('commit')).toBeLessThan(steps.indexOf('emit'))
    expect(em.create).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
    expect(transaction.findOne).toHaveBeenNthCalledWith(1, expect.anything(), {
      recipientUserId: baseCtx.userId,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      type: 'system',
      groupKey,
    })
    expect(eventBus.emit).toHaveBeenCalledWith(NOTIFICATION_EVENTS.CREATED, expect.objectContaining({
      notificationId: result[0].id,
    }), { persistent: true, tenantId: '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e', organizationId: '05676ba5-0730-420a-b035-1855bd4484bc' })
  })

  it.each(['unread', 'read', 'actioned', 'dismissed'] as const)(
    'preserves an existing %s grouped notification without returning it or emitting events',
    async (status) => {
      const { transaction, queries, eventBus, service } = buildDeduplicatedBatchHarness()
      const existing = Object.freeze({
        id: 'note-existing',
        title: 'Original warning',
        body: 'Original body',
        status,
        createdAt: new Date('2026-10-17T10:00:00.000Z'),
        readAt: new Date('2026-10-17T11:00:00.000Z'),
        dismissedAt: status === 'dismissed' ? new Date('2026-10-17T12:00:00.000Z') : null,
      })
      transaction.findOne.mockResolvedValue(existing)

      const result = await service.createBatch({
        type: 'system',
        title: 'Replacement warning',
        body: 'Replacement body',
        recipientUserIds: [baseCtx.userId],
        groupKey: 'system:daily:2026-10-18',
      }, baseCtx, { skipExistingGroup: true })

      expect(result).toEqual([])
      expect(existing).toEqual({
        id: 'note-existing',
        title: 'Original warning',
        body: 'Original body',
        status,
        createdAt: new Date('2026-10-17T10:00:00.000Z'),
        readAt: new Date('2026-10-17T11:00:00.000Z'),
        dismissedAt: status === 'dismissed' ? new Date('2026-10-17T12:00:00.000Z') : null,
      })
      expect(transaction.findOne).toHaveBeenCalledWith(expect.anything(), {
        recipientUserId: baseCtx.userId,
        tenantId: baseCtx.tenantId,
        organizationId: null,
        type: 'system',
        groupKey: 'system:daily:2026-10-18',
      })
      expect(queries).toHaveLength(1)
      expect(transaction.create).not.toHaveBeenCalled()
      expect(invalidateCrudCache).not.toHaveBeenCalled()
      expect(eventBus.emit).not.toHaveBeenCalled()
    },
  )

  it('retries a failed enqueue for an already committed group only until publication', async () => {
    const { transaction, eventBus, service } = buildDeduplicatedBatchHarness()
    const content = {
      type: 'system',
      title: 'Update',
      recipientUserIds: [baseCtx.userId],
      groupKey: 'messages.new:one',
    }
    const publish = () => service.createBatch(content, baseCtx, { skipExistingGroup: true })
    jest.mocked(findOneWithDecryption).mockImplementationOnce(async () => transaction.create.mock.results[0].value)
    eventBus.emit.mockRejectedValueOnce(new Error('Queue unavailable'))
    await expect(publish()).rejects.toThrow('Queue unavailable')

    const existing = transaction.create.mock.results[0].value
    transaction.findOne.mockResolvedValue(existing)
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(existing)
    await expect(publish()).resolves.toEqual([])
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_EVENTS.CREATED,
      expect.objectContaining({ notificationId: existing.id }),
      expect.objectContaining({ persistent: true }),
    )
    eventBus.emit.mockClear()
    await expect(publish()).resolves.toEqual([])
    expect(transaction.create).toHaveBeenCalledTimes(1)
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it.each(['single', 'batch'])('recovers the first failed enqueue for an ordinary %s group', async (mode) => {
    const { transaction, eventBus, service } = buildDeduplicatedBatchHarness()
    const content = { ...baseNotificationInput, groupKey: 'messages.delivery_failed:one' }
    const publish = () => mode === 'single'
      ? service.create(content, baseCtx)
      : service.createBatch({ ...content, recipientUserIds: [content.recipientUserId] }, baseCtx)
    jest.mocked(findOneWithDecryption).mockImplementationOnce(async () => transaction.create.mock.results[0].value)
    eventBus.emit.mockRejectedValueOnce(new Error('Queue unavailable'))
    await expect(publish()).rejects.toThrow('Queue unavailable')
    const existing = transaction.create.mock.results[0].value
    transaction.findOne.mockResolvedValue(existing)
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(existing)
    eventBus.emit.mockClear()

    await publish()
    expect(eventBus.emit).toHaveBeenNthCalledWith(
      1, NOTIFICATION_EVENTS.CREATED, expect.not.objectContaining({ refreshed: true }), expect.anything(),
    )
    eventBus.emit.mockClear()
    await publish()
    expect(eventBus.emit).toHaveBeenNthCalledWith(
      1, NOTIFICATION_EVENTS.CREATED, expect.objectContaining({ refreshed: true }), expect.anything(),
    )
    expect(transaction.create).toHaveBeenCalledTimes(1)
  })

  it('updates the live bell of a published recipient when the next handoff fails', async () => {
    const { transaction, eventBus, service } = buildDeduplicatedBatchHarness()
    const first = '10000000-0000-4000-8000-000000000001'
    const second = '20000000-0000-4000-8000-000000000002'
    jest.mocked(findOneWithDecryption).mockImplementationOnce(async () => transaction.create.mock.results[1].value)
    eventBus.emit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Queue unavailable'))

    await expect(service.createBatch({
      type: 'system', title: 'Update', groupKey: 'messages.new:two', recipientUserIds: [first, second],
    }, baseCtx, { skipExistingGroup: true })).rejects.toThrow('Queue unavailable')
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_SSE_EVENTS.BATCH_CREATED,
      expect.objectContaining({ recipientUserIds: [first], count: 1 }),
      undefined,
    )
  })

  it('locks deduplicated recipients in stable order and emits events only for new rows', async () => {
    const { transaction, queries, eventBus, service } = buildDeduplicatedBatchHarness()
    const firstUserId = '10000000-0000-4000-8000-000000000001'
    const secondUserId = '20000000-0000-4000-8000-000000000002'
    const thirdUserId = '30000000-0000-4000-8000-000000000003'
    transaction.findOne.mockImplementation(async (_entity, where: { recipientUserId: string }) => {
      if (where.recipientUserId === firstUserId) return { id: 'note-read', status: 'read' }
      if (where.recipientUserId === secondUserId) return { id: 'note-dismissed', status: 'dismissed' }
      return null
    })

    const result = await service.createBatch({
      type: 'system',
      title: 'Hello',
      recipientUserIds: [thirdUserId, firstUserId, secondUserId, firstUserId],
      groupKey: 'system:daily:2026-10-18',
    }, baseCtx, { skipExistingGroup: true })

    expect(queries.map((query) => query.parameters[0])).toEqual([
      `notifications:${baseCtx.tenantId}:global:${firstUserId}:system:system:daily:2026-10-18`,
      `notifications:${baseCtx.tenantId}:global:${secondUserId}:system:system:daily:2026-10-18`,
      `notifications:${baseCtx.tenantId}:global:${thirdUserId}:system:system:daily:2026-10-18`,
      `notifications:${baseCtx.tenantId}:global:${thirdUserId}:system:system:daily:2026-10-18`,
    ])
    expect(result.map((notification) => notification.recipientUserId)).toEqual([thirdUserId])
    expect(transaction.create).toHaveBeenCalledTimes(1)
    expect(eventBus.emit).toHaveBeenCalledTimes(3)
    expect(eventBus.emit).toHaveBeenCalledWith(NOTIFICATION_SSE_EVENTS.BATCH_CREATED, expect.objectContaining({
      recipientUserIds: [thirdUserId],
      count: 1,
    }), undefined)
    expect(eventBus.emit).toHaveBeenCalledWith(NOTIFICATION_SSE_EVENTS.CREATED, expect.objectContaining({
      recipientUserId: thirdUserId,
    }), undefined)
    expect(eventBus.emit).toHaveBeenCalledWith(NOTIFICATION_EVENTS.CREATED, expect.objectContaining({
      recipientUserId: thirdUserId,
    }), { persistent: true, tenantId: null, organizationId: null })
  })

  it.each([undefined, '', ' \t\n '])('rejects invalid deduplicated group key %p before side effects', async (groupKey) => {
    const { em, transaction, queries, eventBus, service } = buildDeduplicatedBatchHarness()

    await expect(service.createBatch({
      type: 'system',
      title: 'Hello',
      recipientUserIds: [baseCtx.userId],
      groupKey,
    }, baseCtx, { skipExistingGroup: true })).rejects.toThrow('Notification group key is required')

    expect(em.fork).not.toHaveBeenCalled()
    expect(em.transactional).not.toHaveBeenCalled()
    expect(transaction.findOne).not.toHaveBeenCalled()
    expect(transaction.create).not.toHaveBeenCalled()
    expect(queries).toEqual([])
    expect(invalidateCrudCache).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('propagates a deduplicated group lock failure and allows the delivery to be retried', async () => {
    const { transaction, executeQuery, eventBus, service } = buildDeduplicatedBatchHarness()
    const lockError = new Error('advisory lock unavailable')
    executeQuery.mockRejectedValueOnce(lockError)
    const input = {
      type: 'system',
      title: 'Hello',
      recipientUserIds: [baseCtx.userId],
      groupKey: 'system:daily:2026-10-18',
    }

    await expect(service.createBatch(input, baseCtx, { skipExistingGroup: true })).rejects.toBe(lockError)
    expect(transaction.findOne).not.toHaveBeenCalled()
    expect(transaction.create).not.toHaveBeenCalled()
    expect(transaction.flush).not.toHaveBeenCalled()
    expect(invalidateCrudCache).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()

    const retried = await service.createBatch(input, baseCtx, { skipExistingGroup: true })
    expect(retried).toHaveLength(1)
    expect(transaction.create).toHaveBeenCalledTimes(1)
    expect(eventBus.emit).toHaveBeenCalledTimes(3)
  })

  it('does not suppress a deduplicated group after a rolled-back write fails', async () => {
    const { em, transaction, eventBus, service } = buildDeduplicatedBatchHarness()
    const writeError = new Error('notification flush failed')
    transaction.flush.mockRejectedValueOnce(writeError)
    const input = {
      type: 'system',
      title: 'Hello',
      recipientUserIds: [baseCtx.userId],
      groupKey: 'system:daily:2026-10-18',
    }

    await expect(service.createBatch(input, baseCtx, { skipExistingGroup: true })).rejects.toBe(writeError)
    expect(invalidateCrudCache).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()

    const retried = await service.createBatch(input, baseCtx, { skipExistingGroup: true })
    expect(retried).toHaveLength(1)
    expect(em.transactional).toHaveBeenCalledTimes(2)
    expect(transaction.create).toHaveBeenCalledTimes(2)
    expect(eventBus.emit).toHaveBeenCalledTimes(3)
  })

  it('serializes concurrent grouped batches and preserves a dismissed notification on retry', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const committed = new Map<string, Notification>()
    const lockTails = new Map<string, Promise<void>>()
    const transactions: ReturnType<typeof buildEm>[] = []
    const lockKeyFor = (group: {
      tenantId: string
      organizationId?: string | null
      recipientUserId: string
      type: string
      groupKey?: string | null
    }) => `notifications:${group.tenantId}:${group.organizationId ?? 'global'}:${group.recipientUserId}:${group.type}:${group.groupKey}`

    em.transactional.mockImplementation(async (callback: (transaction: ReturnType<typeof buildEm>) => Promise<unknown>) => {
      const transaction = buildEm()
      const db = createCompileKysely()
      const heldKeys = new Set<string>()
      const releases: Array<() => void> = []
      const pending: Notification[] = []
      const executor = db.getExecutor() as unknown as {
        executeQuery: (query: CompiledQuery) => Promise<{ rows: unknown[] }>
      }
      executor.executeQuery = async (query) => {
        expect(query.sql).toBe('select pg_advisory_xact_lock(hashtext($1))')
        const lockKey = String(query.parameters[0])
        if (!heldKeys.has(lockKey)) {
          const previous = lockTails.get(lockKey) ?? Promise.resolve()
          let releaseLock: () => void = () => undefined
          const released = new Promise<void>((resolve) => { releaseLock = resolve })
          lockTails.set(lockKey, previous.then(() => released))
          await previous
          heldKeys.add(lockKey)
          releases.push(releaseLock)
        }
        return { rows: [] }
      }
      transaction.getKysely.mockReturnValue(db)
      transaction.findOne.mockImplementation(async (_entity, where: Parameters<typeof lockKeyFor>[0]) => {
        const lockKey = lockKeyFor(where)
        expect(heldKeys.has(lockKey)).toBe(true)
        return committed.get(lockKey) ?? null
      })
      transaction.create.mockImplementation((_entity, data: Notification) => {
        expect(heldKeys.has(lockKeyFor(data))).toBe(true)
        const notification = {
          id: 'note-concurrent',
          status: 'unread',
          createdAt: new Date('2026-10-18T10:00:00.000Z'),
          ...data,
        } as Notification
        pending.push(notification)
        return notification
      })
      transactions.push(transaction)
      try {
        const result = await callback(transaction)
        for (const notification of pending) committed.set(lockKeyFor(notification), notification)
        return result
      } finally {
        for (const release of releases) release()
      }
    })
    const service = createNotificationService({ em, eventBus })
    const input = {
      type: 'system',
      title: 'Concurrent warning',
      recipientUserIds: [baseCtx.userId],
      groupKey: 'system:daily:2026-10-18',
    }

    const results = await Promise.all([
      service.createBatch(input, baseCtx, { skipExistingGroup: true }),
      service.createBatch(input, baseCtx, { skipExistingGroup: true }),
    ])

    expect(results.map((result) => result.length).sort()).toEqual([0, 1])
    expect(committed.size).toBe(1)
    expect(transactions).toHaveLength(2)
    expect(transactions[0]).not.toBe(transactions[1])
    expect(transactions.reduce((count, transaction) => count + transaction.create.mock.calls.length, 0)).toBe(1)
    expect(eventBus.emit).toHaveBeenCalledTimes(3)
    expect(eventBus.emit.mock.calls.filter(([event]) => event === NOTIFICATION_SSE_EVENTS.CREATED)).toHaveLength(1)

    const notification = Array.from(committed.values())[0]
    notification.status = 'dismissed'
    notification.dismissedAt = new Date('2026-10-18T11:00:00.000Z')
    const dismissed = { ...notification }
    const retried = await service.createBatch(input, baseCtx, { skipExistingGroup: true })

    expect(retried).toEqual([])
    expect(committed.size).toBe(1)
    expect(notification).toEqual(dismissed)
    expect(transactions[2].create).not.toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledTimes(3)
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

  it('marks a notification as read and broadcasts its read state once to the recipient', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createNotificationService({ em, eventBus })

    const notification: Notification = {
      id: 'note-2',
      recipientUserId: baseCtx.userId ?? null,
      tenantId: baseCtx.tenantId,
      organizationId: 'org-1',
      createdAt: new Date(),
      status: 'unread',
      readAt: null,
    } as Notification

    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(notification)

    const result = await service.markAsRead(notification.id, baseCtx)

    expect(result.status).toBe('read')
    expect(result.readAt).toBeInstanceOf(Date)
    expect(em.flush).toHaveBeenCalled()
    await service.markAsRead(notification.id, baseCtx)
    expect(eventBus.emit).toHaveBeenCalledTimes(2)
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_EVENTS.READ,
      expect.objectContaining({
        notificationId: notification.id,
        userId: baseCtx.userId,
        tenantId: baseCtx.tenantId,
      }),
      { tenantId: baseCtx.tenantId, organizationId: 'org-1' }
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_SSE_EVENTS.CREATED,
      expect.objectContaining({
        tenantId: baseCtx.tenantId,
        organizationId: 'org-1',
        recipientUserId: baseCtx.userId,
        notification: expect.objectContaining({ id: notification.id, status: 'read', readAt: result.readAt?.toISOString() }),
      }),
      { tenantId: baseCtx.tenantId, organizationId: 'org-1' },
    )
  })

  it.each([{ channels: ['push'] }, { expiresAt: new Date(0) }])('keeps hidden reads out of the bell for %o', async (visibility) => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createNotificationService({ em, eventBus })
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce({
      id: 'hidden',
      recipientUserId: baseCtx.userId,
      tenantId: baseCtx.tenantId,
      status: 'unread',
      ...visibility,
    })
    await service.markAsRead('hidden', baseCtx)
    expect(eventBus.emit).toHaveBeenCalledTimes(1)
    expect(eventBus.emit.mock.calls[0][0]).toBe(NOTIFICATION_EVENTS.READ)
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

  it.each(['single', 'bulk'])('keeps personal %s reads internal even with an active organization', async (mode) => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createNotificationService({ em, eventBus })
    const ctx = { ...baseCtx, organizationId: 'org-1', organizationIds: ['org-1', 'org-2'] }
    const personal = {
      id: 'personal-note',
      tenantId: ctx.tenantId,
      organizationId: null,
      recipientUserId: ctx.userId,
      status: 'unread',
      createdAt: new Date(),
    }

    if (mode === 'single') {
      ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(personal)
      await service.markAsRead(personal.id, ctx)
    } else {
      mockBulkReadDatabase(em).mockResolvedValueOnce({ rows: [{ id: personal.id }] })
      ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([{ ...personal, status: 'read' }])
      await expect(service.markAllAsRead(ctx)).resolves.toBe(1)
    }

    expect(eventBus.emit).toHaveBeenCalledWith(
      NOTIFICATION_SSE_EVENTS.CREATED,
      expect.objectContaining({ recipientUserId: ctx.userId, tenantId: ctx.tenantId, organizationId: null }),
      undefined,
    )
    expect(eventBus.emit.mock.calls.filter(([event]) => event === NOTIFICATION_EVENTS.READ)).toEqual([[
      NOTIFICATION_EVENTS.READ,
      { notificationId: personal.id, userId: ctx.userId, tenantId: ctx.tenantId },
      { tenantId: null, organizationId: null },
    ]])
  })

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
        'and ("channels" is null or "channels" @> $5::jsonb) ' +
        'and ("expires_at" is null or "expires_at" > CURRENT_TIMESTAMP) and "organization_id" = $6 returning "id"',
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
        expect.objectContaining({ notificationId: note.id, userId: baseCtx.userId, tenantId: baseCtx.tenantId }),
        { tenantId: '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e', organizationId: 'org-1' }
      )
      expect(eventBus.emit).toHaveBeenCalledWith(
        NOTIFICATION_SSE_EVENTS.CREATED,
        expect.objectContaining({
          tenantId: note.tenantId,
          organizationId: note.organizationId,
          recipientUserId: note.recipientUserId,
          notification: expect.objectContaining({ id: note.id, status: 'read' }),
        }),
        { tenantId: '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e', organizationId: 'org-1' }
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

  it('includes a notification that shares the since cursor timestamp (inclusive bound)', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const since = '2026-07-22T12:00:00.000Z'
    const tiedNotification = {
      id: 'tied-notification',
      createdAt: new Date(since),
      status: 'unread',
    } as unknown as Notification
    em.find.mockResolvedValue([tiedNotification])
    em.count.mockResolvedValue(0)
    const service = createNotificationService({ em, eventBus })

    const result = await service.getPollData(baseCtx, since)

    expect(em.find).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      createdAt: { $gte: new Date(since) },
    }), {
      orderBy: { createdAt: 'desc' },
      limit: 50,
    })
    expect(result.recent.map((item) => item.id)).toEqual(['tied-notification'])
    // No notification is strictly newer than `since`, so this is a re-delivery of the
    // already-seen boundary row, not new data for the caller to surface.
    expect(result.hasNew).toBe(false)
  })

  it('reports hasNew only when a notification is strictly newer than the since cursor', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const since = '2026-07-22T12:00:00.000Z'
    const tiedNotification = {
      id: 'tied-notification',
      createdAt: new Date(since),
      status: 'unread',
    } as unknown as Notification
    const newerNotification = {
      id: 'newer-notification',
      createdAt: new Date('2026-07-22T12:00:01.000Z'),
      status: 'unread',
    } as unknown as Notification
    em.find.mockResolvedValue([newerNotification, tiedNotification])
    em.count.mockResolvedValue(0)
    const service = createNotificationService({ em, eventBus })

    const result = await service.getPollData(baseCtx, since)

    expect(result.hasNew).toBe(true)
    expect(result.recent.map((item) => item.id)).toEqual(['newer-notification', 'tied-notification'])
  })

  it('executes notification action via command bus', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const commandBus = { execute: jest.fn().mockResolvedValue({ result: { ok: true } }) }
    const container = { resolve: jest.fn() }
    const service = createNotificationService({ em, eventBus, commandBus, container })

    const notification: Notification = {
      id: 'note-3',
      type: approvalType.type,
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
      actionCtx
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
      }),
      { tenantId: null, organizationId: null }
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

    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('releases the claim when the dispatched command fails so the action can be retried', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const commandError = new Error('command exploded')
    const commandBus = { execute: jest.fn().mockRejectedValue(commandError) }
    const container = { resolve: jest.fn() }

    // Compile every UPDATE the service issues so the claim and its release can be
    // asserted as SQL, without executing anything.
    const compiler = createCompileKysely()
    const updates: Array<{ sql: string; parameters: readonly unknown[] }> = []
    em.getKysely.mockReturnValue({
      updateTable: (table: string) => {
        let builder: any = compiler.updateTable(table)
        const chain: any = {
          set: (payload: Record<string, unknown>) => {
            builder = builder.set(payload)
            return chain
          },
          where: (...args: unknown[]) => {
            builder = builder.where(...args)
            return chain
          },
          executeTakeFirst: async () => {
            updates.push(builder.compile())
            return { numUpdatedRows: BigInt(1) }
          },
        }
        return chain
      },
    })

    const service = createNotificationService({ em, eventBus, commandBus, container })

    const notification: Notification = {
      id: 'note-retry',
      type: approvalType.type,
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
      service.executeAction(notification.id, { actionId: 'approve', payload: {} }, actionCtx)
    ).rejects.toBe(commandError)

    // First UPDATE claims the notification; the second releases it back to its
    // prior, retryable state instead of leaving it locked as `actioned`.
    expect(updates).toHaveLength(2)
    const [claim, release] = updates
    expect(claim.sql).toContain('"status" != $')
    expect(claim.sql).toContain('"actioned_at" is null')
    const claimedAt = claim.parameters.find((parameter) => parameter instanceof Date)
    expect(claimedAt).toBeInstanceOf(Date)

    // The release is keyed on the claim itself (its timestamp and action id), not on
    // `status`, and it only resets `status` when the row is still `actioned` — so a
    // dismissal that landed while the command ran is kept and the claim still clears.
    expect(release.sql).toMatch(/set "status" = case when status = 'actioned' then \$\d+ else status end/)
    expect(release.sql).toMatch(/where .*"actioned_at" = \$\d+ and "action_taken" = \$\d+$/)
    expect(release.sql).not.toMatch(/where.*"status" =/)
    expect(release.parameters).toEqual([
      'unread',
      null,
      null,
      'note-retry',
      baseCtx.userId,
      baseCtx.tenantId,
      claimedAt,
      'approve',
    ])

    // The failed action did not persist an actioned state or emit the actioned event.
    expect(em.flush).not.toHaveBeenCalled()
    expect(jest.mocked(eventBus.emit).mock.calls.map(([event]) => event)).not.toContain(NOTIFICATION_EVENTS.ACTIONED)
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
      type: approvalType.type,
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
      service.executeAction('note-race', input, actionCtx),
      service.executeAction('note-race', input, actionCtx),
    ])

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled')
    const rejected = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[]
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toMatchObject({ status: 409 })
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it.each(['dismissed', 'read', 'unread'] as const)(
    'rejects an executed action on a %s notification without dispatching the command',
    async (status) => {
      const em = buildEm()
      const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
      const commandBus = { execute: jest.fn().mockResolvedValue({ result: { ok: true } }) }
      const container = { resolve: jest.fn() }
      const service = createNotificationService({ em, eventBus, commandBus, container })

      const notification: Notification = {
        id: 'note-executed',
        recipientUserId: baseCtx.userId ?? null,
        tenantId: baseCtx.tenantId,
        status,
        readAt: new Date('2026-01-01T10:00:00.000Z'),
        actionedAt: new Date('2026-01-01T10:00:00.000Z'),
        actionTaken: 'approve',
        dismissedAt: status === 'dismissed' ? new Date('2026-01-01T10:05:00.000Z') : null,
        sourceEntityId: '1f9d8d1c-319f-48d4-b803-77665b6b2510',
        actionData: {
          actions: [{ id: 'approve', label: 'Approve', commandId: 'sales.approve' }],
          primaryActionId: 'approve',
        },
      } as Notification

      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(notification)

      await expect(
        service.executeAction(notification.id, { actionId: 'approve', payload: {} }, baseCtx)
      ).rejects.toMatchObject({
        status: 409,
        body: { code: 'notification_action_already_executed' },
      })

      expect(commandBus.execute).not.toHaveBeenCalled()
      expect(notification.status).toBe(status)
      expect(jest.mocked(eventBus.emit).mock.calls.map(([event]) => event)).not.toContain(NOTIFICATION_EVENTS.ACTIONED)
    },
  )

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
        { tenantId: null, organizationId: null },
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
      { tenantId: null, organizationId: null },
    )
  })

  it('re-arms an actioned grouped notification so its action can be executed again', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const commandBus = { execute: jest.fn().mockResolvedValue({ result: { ok: true } }) }
    const container = { resolve: jest.fn() }
    const service = createNotificationService({ em, eventBus, commandBus, container })

    const existing = {
      id: 'note-grouped',
      recipientUserId: baseNotificationInput.recipientUserId,
      tenantId: baseCtx.tenantId,
      organizationId: null,
      type: approvalType.type,
      groupKey: 'approval-1',
      status: 'actioned',
      readAt: new Date('2026-01-01T10:00:00.000Z'),
      actionedAt: new Date('2026-01-01T10:00:00.000Z'),
      actionTaken: 'approve',
      actionResult: { ok: true },
      channels: null,
    } as unknown as Notification
    em.findOne.mockResolvedValue(existing)

    await service.create(
      {
        ...baseNotificationInput,
        type: approvalType.type,
        groupKey: 'approval-1',
        sourceEntityId: '1f9d8d1c-319f-48d4-b803-77665b6b2510',
        actions: [{ id: 'approve', label: 'Approve', commandId: 'sales.approve' }],
      },
      baseCtx,
    )

    expect(existing.status).toBe('unread')
    expect(existing.actionedAt).toBeNull()
    expect(existing.actionTaken).toBeNull()

    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(existing)
    await service.executeAction(existing.id, { actionId: 'approve', payload: {} }, actionCtx)

    expect(commandBus.execute).toHaveBeenCalledTimes(1)
    expect(existing.status).toBe('actioned')
    expect(existing.actionTaken).toBe('approve')
  })

  describe('batched channel preference resolution', () => {
    const strategies = [
      { id: 'in_app', deliver: jest.fn() },
      { id: 'email', deliver: jest.fn() },
      { id: 'push', deliver: jest.fn() },
    ]

    it('loads preferences in a single batched query with exact parity to single-user create', async () => {
      const strategiesSpy = jest
        .spyOn(deliveryStrategies, 'getNotificationDeliveryStrategies')
        .mockReturnValue(strategies)

      const userIds = [
        '11111111-1111-4111-8111-111111111111', // default-enabled (no rows)
        '22222222-2222-4222-8222-222222222222', // explicitly enabled email
        '33333333-3333-4333-8333-333333333333', // opted out of email + push
        '44444444-4444-4444-8444-444444444444', // opted out of all channels
      ]
      const storedPreferences = [
        { tenantId: baseCtx.tenantId, userId: userIds[1], notificationTypeId: 'sales.order.created', channel: 'email', enabled: true },
        { tenantId: baseCtx.tenantId, userId: userIds[2], notificationTypeId: 'sales.order.created', channel: 'email', enabled: false },
        { tenantId: baseCtx.tenantId, userId: userIds[2], notificationTypeId: 'sales.order.created', channel: 'push', enabled: false },
        { tenantId: baseCtx.tenantId, userId: userIds[3], notificationTypeId: 'sales.order.created', channel: 'in_app', enabled: false },
        { tenantId: baseCtx.tenantId, userId: userIds[3], notificationTypeId: 'sales.order.created', channel: 'email', enabled: false },
        { tenantId: baseCtx.tenantId, userId: userIds[3], notificationTypeId: 'sales.order.created', channel: 'push', enabled: false },
      ]

      try {
        // 1) Batch path via createBatch -> resolveChannelsForRecipients
        const batchEm = buildEm()
        batchEm.find.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
          if (entity === NotificationPreference) {
            const inIds = (where.userId as { $in?: string[] })?.$in ?? []
            return storedPreferences.filter(
              (row) =>
                row.tenantId === where.tenantId &&
                row.notificationTypeId === where.notificationTypeId &&
                inIds.includes(row.userId),
            )
          }
          return []
        })
        batchEm.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({
          id: `batch-${String(data.recipientUserId)}`,
          createdAt: new Date('2026-12-23T12:00:00.000Z'),
          ...data,
        }))
        ;(getScopedNotificationRecipientUserIds as jest.Mock).mockImplementation(
          async (_db: unknown, _tenantId: string, _orgId: string | null, ids: string[]) => ids,
        )

        const batchService = createNotificationService({
          em: batchEm as never,
          eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
        })
        const batchResult = await batchService.createBatch(
          {
            recipientUserIds: userIds,
            type: 'sales.order.created',
            title: 'Order created',
          },
          baseCtx,
        )

        const prefFindCalls = batchEm.find.mock.calls.filter(([entity]) => entity === NotificationPreference)
        const prefFindOneCalls = batchEm.findOne.mock.calls.filter(([entity]) => entity === NotificationPreference)
        expect(prefFindCalls).toHaveLength(1)
        expect(prefFindOneCalls).toHaveLength(0)

        const batchChannelsByUser = Object.fromEntries(
          batchResult.map((note) => [note.recipientUserId, note.channels]),
        )
        expect(batchChannelsByUser).toEqual({
          [userIds[0]]: ['in_app', 'email', 'push'],
          [userIds[1]]: ['in_app', 'email', 'push'],
          [userIds[2]]: ['in_app'],
          [userIds[3]]: [],
        })

        // 2) Single-user path via create -> resolveChannelsFor (parity check)
        const singleEm = buildEm()
        singleEm.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
          if (entity === NotificationPreference) {
            return (
              storedPreferences.find(
                (row) =>
                  row.tenantId === where.tenantId &&
                  row.userId === where.userId &&
                  row.notificationTypeId === where.notificationTypeId &&
                  row.channel === where.channel,
              ) ?? null
            )
          }
          return null
        })
        singleEm.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({
          id: `single-${String(data.recipientUserId)}`,
          createdAt: new Date('2026-12-23T12:00:00.000Z'),
          ...data,
        }))
        const singleService = createNotificationService({
          em: singleEm as never,
          eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
        })

        const singleChannelsByUser: Record<string, string[] | null | undefined> = {}
        for (const recipientUserId of userIds) {
          const note = await singleService.create(
            {
              recipientUserId,
              type: 'sales.order.created',
              title: 'Order created',
            },
            baseCtx,
          )
          singleChannelsByUser[recipientUserId] = note.channels
        }

        expect(batchChannelsByUser).toEqual(singleChannelsByUser)
      } finally {
        strategiesSpy.mockRestore()
      }
    })

    it('preserves targetChannels, typeOverrides.channels, and nonOptOut override semantics in batch mode', async () => {
      const strategiesSpy = jest
        .spyOn(deliveryStrategies, 'getNotificationDeliveryStrategies')
        .mockReturnValue(strategies)

      const userIds = [
        '55555555-5555-4555-8555-555555555555',
        '66666666-6666-4666-8666-666666666666',
      ]

      try {
        ;(getScopedNotificationRecipientUserIds as jest.Mock).mockImplementation(
          async (_db: unknown, _tenantId: string, _orgId: string | null, ids: string[]) => ids,
        )

        type TypeOverrideRow = {
          notification_type_id: string
          channels: string[] | null
          non_opt_out: boolean | null
        }
        interface TypeOverrideQueryChain {
          select: () => TypeOverrideQueryChain
          where: () => TypeOverrideQueryChain
          execute: () => Promise<TypeOverrideRow[]>
        }
        const createTypeOverrideKysely = (rows: TypeOverrideRow[]) => ({
          selectFrom: () => {
            const chain: TypeOverrideQueryChain = {
              select: () => chain,
              where: () => chain,
              execute: async () => rows,
            }
            return chain
          },
        })

        // Case A: typeOverrides restricts eligible channels to ['in_app', 'email'],
        // targetChannels restricts to ['email', 'push'] -> intersection is ['email'].
        // userIds[1] opted out of email -> only userIds[0] gets ['email'].
        const emOverride = buildEm()
        emOverride.getKysely.mockReturnValue(
          createTypeOverrideKysely([
            { notification_type_id: 'sales.order.created', channels: ['in_app', 'email'], non_opt_out: false },
          ]),
        )
        emOverride.find.mockResolvedValue([
          { tenantId: baseCtx.tenantId, userId: userIds[1], notificationTypeId: 'sales.order.created', channel: 'email', enabled: false },
        ])
        emOverride.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({
          id: `ov-${String(data.recipientUserId)}`,
          createdAt: new Date('2026-12-23T12:00:00.000Z'),
          ...data,
        }))

        const serviceOverride = createNotificationService({
          em: emOverride as never,
          eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
        })
        const overrideResult = await serviceOverride.createBatch(
          {
            recipientUserIds: userIds,
            type: 'sales.order.created',
            title: 'Order created',
            channels: ['email', 'push'],
          },
          baseCtx,
        )
        expect(overrideResult.map((note) => [note.recipientUserId, note.channels])).toEqual([
          [userIds[0], ['email']],
          [userIds[1], []],
        ])
        expect(emOverride.find).toHaveBeenCalledTimes(1)

        // Case B: typeOverrides sets nonOptOut: true -> bypasses user opt-outs and skips preference query.
        const emNonOptOut = buildEm()
        emNonOptOut.getKysely.mockReturnValue(
          createTypeOverrideKysely([
            { notification_type_id: 'security.alert', channels: ['in_app', 'email'], non_opt_out: true },
          ]),
        )
        emNonOptOut.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({
          id: `noo-${String(data.recipientUserId)}`,
          createdAt: new Date('2026-12-23T12:00:00.000Z'),
          ...data,
        }))

        const serviceNonOptOut = createNotificationService({
          em: emNonOptOut as never,
          eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
        })
        const nonOptOutResult = await serviceNonOptOut.createBatch(
          {
            recipientUserIds: userIds,
            type: 'security.alert',
            title: 'Security alert',
          },
          baseCtx,
        )
        expect(nonOptOutResult.map((note) => [note.recipientUserId, note.channels])).toEqual([
          [userIds[0], ['in_app', 'email']],
          [userIds[1], ['in_app', 'email']],
        ])
        expect(emNonOptOut.find).not.toHaveBeenCalled()
        expect(emNonOptOut.findOne).not.toHaveBeenCalled()
      } finally {
        strategiesSpy.mockRestore()
      }
    })
  })
})
