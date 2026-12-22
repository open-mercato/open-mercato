/** @jest-environment node */

// Must be set before `@open-mercato/shared/lib/crud/cache` memoizes `isCrudCacheEnabled()`.
process.env.ENABLE_CRUD_API_CACHE = 'true'

import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { createCacheService, type CacheStrategy } from '@open-mercato/cache'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  Notification,
  NotificationPreference,
  NotificationType,
  NotificationTypeOverride,
  type NotificationStatus,
} from '../../data/entities'
import { createNotificationService } from '../../lib/notificationService'
import {
  DEFAULT_NOTIFICATIONS_RETENTION_DAYS,
  NOTIFICATIONS_MODULE_ID,
  NOTIFICATIONS_RETENTION_ENV_VAR,
  NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
} from '../../lib/retention'
import type { NotificationScope } from '../../lib/routeHelpers'
import {
  Migration20261214235000_notifications_retention_indexes,
  NOTIFICATIONS_RETENTION_INDEXES,
} from '../../migrations/Migration20261214235000_notifications_retention_indexes'
import { setup as notificationsSetup } from '../../setup'
import notificationsRetentionHandle, { handleNotificationsRetentionPruneJob } from '../retention-prune'

let activeRouteContext: {
  em: EntityManager
  cache: CacheStrategy
  scope: NotificationScope
} | null = null

jest.mock('../../lib/routeHelpers', () => {
  const actual = jest.requireActual('../../lib/routeHelpers')
  const resolveContext = async () => {
    if (!activeRouteContext) {
      throw new Error('[internal] Test route context not configured')
    }
    const { em, cache, scope } = activeRouteContext
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'cache') return cache
        if (name === 'eventBus') return { emit: async () => undefined }
        throw new Error(`[internal] unexpected route resolve(${name})`)
      },
    }
    return {
      ctx: { container },
      scope,
    }
  }
  return {
    ...actual,
    resolveNotificationContext: resolveContext,
    resolveGuardedNotificationContext: async () => {
      const resolved = await resolveContext()
      const guard = await actual.requireResolvedNotificationTenantScope(resolved.scope)
      return guard ? { ok: false, response: guard } : { ok: true, ...resolved }
    },
  }
})

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const RETENTION_WINDOW_MS = DEFAULT_NOTIFICATIONS_RETENTION_DAYS * DAY_MS

function collectMigrationSql(
  migrationClass: { prototype: { up: () => void; down: () => void } },
  direction: 'up' | 'down',
): string[] {
  const instance = Object.create(migrationClass.prototype) as {
    up: () => void
    down: () => void
  }
  const statements: string[] = []
  Object.defineProperty(instance, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  instance[direction]()
  return statements
}

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `pg-notifications-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describeWithPostgres('TC-NOTIFICATIONS-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined
  let cache: CacheStrategy

  const savedEnv = {
    retentionDays: process.env[NOTIFICATIONS_RETENTION_ENV_VAR],
    encryption: process.env.TENANT_DATA_ENCRYPTION,
    crudCache: process.env.ENABLE_CRUD_API_CACHE,
  }

  function em(): EntityManager {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM not initialized')
    return orm.em
  }

  function fork(): EntityManager {
    return em().fork()
  }

  function makeWorkerContext(customCache: CacheStrategy = cache) {
    const container = {
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        if (name === 'cache') return customCache as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
    return {
      jobId: `pg-notifications-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      container,
      resolve: container.resolve,
    }
  }

  async function seedTenantDeliveryObjects(label: string) {
    const f = fork()
    const veryOld = new Date(Date.now() - 180 * DAY_MS)
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const secondUserId = randomUUID()
    const typeId = `notifications.ret.${label}.${tenantId.slice(0, 8)}`
    const overrideId = randomUUID()
    const preferenceId = randomUUID()

    await f.execute(
      `insert into notification_types
        (id, tenant_id, label_key, description_key, category, silent, non_opt_out, created_at, updated_at)
       values (?, ?, ?, null, 'notifications', false, false, ?, ?)`,
      [typeId, tenantId, `${typeId}.label`, veryOld, veryOld],
    )
    await f.execute(
      `insert into notification_type_overrides
        (id, tenant_id, notification_type_id, channels, non_opt_out, created_at, updated_at)
       values (?, ?, ?, '["in_app","push"]'::jsonb, false, ?, ?)`,
      [overrideId, tenantId, typeId, veryOld, veryOld],
    )
    await f.execute(
      `insert into notification_preferences
        (id, tenant_id, user_id, notification_type_id, channel, enabled, created_at, updated_at)
       values (?, ?, ?, ?, 'in_app', true, ?, ?)`,
      [preferenceId, tenantId, userId, typeId, veryOld, veryOld],
    )

    return {
      tenantId,
      organizationId,
      userId,
      secondUserId,
      typeId,
      overrideId,
      preferenceId,
    }
  }

  async function insertNotification(input: {
    tenantId: string
    organizationId: string | null
    recipientUserId: string
    type?: string
    title: string
    status: NotificationStatus
    createdAt: Date
    readAt?: Date | null
    actionedAt?: Date | null
    dismissedAt?: Date | null
    expiresAt?: Date | null
    channels?: string[] | null
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into notifications
        (id, recipient_user_id, type, title, severity, status, channels,
         created_at, read_at, actioned_at, dismissed_at, expires_at, tenant_id, organization_id)
       values (?, ?, ?, ?, 'info', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.recipientUserId,
        input.type ?? 'notifications.retention.test',
        input.title,
        input.status,
        input.channels === undefined ? null : JSON.stringify(input.channels),
        input.createdAt,
        input.readAt ?? null,
        input.actionedAt ?? null,
        input.dismissedAt ?? null,
        input.expiresAt ?? null,
        input.tenantId,
        input.organizationId,
      ],
    )
    return id
  }

  async function readIds(
    table: 'notifications' | 'notification_types' | 'notification_type_overrides' | 'notification_preferences',
  ): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(`select id from ${table} order by id asc`)
    return rows.map((row) => row.id)
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'notifications_ret_pg_test',
        POSTGRES_USER: 'notifications_ret_pg_test',
        POSTGRES_PASSWORD: 'notifications_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'notifications_ret_pg_test',
      user: 'notifications_ret_pg_test',
      password: 'notifications_ret_pg_test',
      entities: [
        Notification,
        NotificationType,
        NotificationTypeOverride,
        NotificationPreference,
      ],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[NOTIFICATIONS_RETENTION_ENV_VAR]
    activeRouteContext = null
    cache = createCacheService({ strategy: 'memory' })
    const f = fork()
    await f.execute('delete from notifications')
    await f.execute('delete from notification_preferences')
    await f.execute('delete from notification_type_overrides')
    await f.execute('delete from notification_types')
  })

  afterAll(async () => {
    if (savedEnv.retentionDays === undefined) delete process.env[NOTIFICATIONS_RETENTION_ENV_VAR]
    else process.env[NOTIFICATIONS_RETENTION_ENV_VAR] = savedEnv.retentionDays
    if (savedEnv.encryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = savedEnv.encryption
    if (savedEnv.crudCache === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = savedEnv.crudCache

    if (orm) await orm.close(true)
    if (postgres) await postgres.stop()
  })

  it('prunes old resolved and expired-past-window rows across two tenants, preserves unread/young/delivery objects, invalidates affected caches while keeping unaffected tenant caches intact, serves visible active readback, and is idempotent', async () => {
    const { GET: listNotificationsGet } = await import('../../api/route')
    const { GET: unreadCountGet } = await import('../../api/unread-count/route')

    const nowMs = Date.now()
    const pastWindow = new Date(nowMs - RETENTION_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(nowMs - RETENTION_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(nowMs - 180 * DAY_MS)
    const futureExpiry = new Date(nowMs + 10 * DAY_MS)

    const tenantA = await seedTenantDeliveryObjects('a')
    const tenantB = await seedTenantDeliveryObjects('b')
    const tenantC = await seedTenantDeliveryObjects('c')

    // Tenant A rows (org-scoped + tenant-wide org=null + second user + push-only visibility check)
    const aOldRead = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'A old read',
      status: 'read',
      createdAt: pastWindow,
      readAt: pastWindow,
    })
    const aOldActioned = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'A old actioned',
      status: 'actioned',
      createdAt: pastWindow,
      actionedAt: pastWindow,
    })
    const aOldDismissed = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.secondUserId,
      title: 'A old dismissed',
      status: 'dismissed',
      createdAt: pastWindow,
      dismissedAt: pastWindow,
    })
    const aTenantWideOldRead = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: null,
      recipientUserId: tenantA.userId,
      title: 'A tenant-wide old read',
      status: 'read',
      createdAt: pastWindow,
      readAt: pastWindow,
    })
    const aExpiredPastWindowUnread = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'A expired past window unread',
      status: 'unread',
      createdAt: veryOld,
      expiresAt: pastWindow,
    })
    const aYoungReadWithOldExpiry = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'A young read with expiry past window',
      status: 'read',
      createdAt: insideWindow,
      readAt: insideWindow,
      expiresAt: pastWindow,
    })
    const aOldUnreadNoExpiry = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'A old unread no expiry',
      status: 'unread',
      createdAt: veryOld,
      expiresAt: null,
    })
    const aOldUnreadFutureExpiry = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'A old unread future expiry',
      status: 'unread',
      createdAt: veryOld,
      expiresAt: futureExpiry,
    })
    const aOldUnreadExpiryInsideWindow = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'A old unread expiry inside window',
      status: 'unread',
      createdAt: veryOld,
      expiresAt: insideWindow,
    })
    const aYoungRead = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'A young read',
      status: 'read',
      createdAt: insideWindow,
      readAt: insideWindow,
    })
    const aPushOnlyOldUnread = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'A push-only old unread',
      status: 'unread',
      createdAt: veryOld,
      channels: ['push'],
    })
    const aUser2ActiveUnread = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.secondUserId,
      title: 'A user2 active unread',
      status: 'unread',
      createdAt: veryOld,
    })

    // Tenant B rows
    const bOldRead = await insertNotification({
      tenantId: tenantB.tenantId,
      organizationId: tenantB.organizationId,
      recipientUserId: tenantB.userId,
      title: 'B old read',
      status: 'read',
      createdAt: pastWindow,
      readAt: pastWindow,
    })
    const bExpiredPastWindowUnread = await insertNotification({
      tenantId: tenantB.tenantId,
      organizationId: tenantB.organizationId,
      recipientUserId: tenantB.userId,
      title: 'B expired past window unread',
      status: 'unread',
      createdAt: veryOld,
      expiresAt: pastWindow,
    })
    const bOldUnreadKept = await insertNotification({
      tenantId: tenantB.tenantId,
      organizationId: tenantB.organizationId,
      recipientUserId: tenantB.userId,
      title: 'B old unread kept',
      status: 'unread',
      createdAt: veryOld,
    })
    const bYoungActionedKept = await insertNotification({
      tenantId: tenantB.tenantId,
      organizationId: tenantB.organizationId,
      recipientUserId: tenantB.userId,
      title: 'B young actioned kept',
      status: 'actioned',
      createdAt: insideWindow,
      actionedAt: insideWindow,
    })

    // Unaffected Tenant C (only active unread notification -> 0 deleted, cache must stay intact)
    const cActiveUnread = await insertNotification({
      tenantId: tenantC.tenantId,
      organizationId: tenantC.organizationId,
      recipientUserId: tenantC.userId,
      title: 'C active unread',
      status: 'unread',
      createdAt: veryOld,
    })

    // Track cache.deleteByTags calls on the real memory cache strategy
    const deleteByTagsSpy = jest.spyOn(cache, 'deleteByTags')

    // Prime real caches through GET /api/notifications and GET /api/notifications/unread-count
    const queryRoute = async (
      tenant: { tenantId: string; organizationId: string },
      userId: string,
    ) => {
      activeRouteContext = {
        em: fork(),
        cache,
        scope: {
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          organizationIds: [tenant.organizationId],
          userId,
        },
      }
      const listRes = await listNotificationsGet(new Request('http://localhost/api/notifications?page=1&pageSize=50'))
      expect(listRes.status).toBe(200)
      const listBody = (await listRes.json()) as { items: Array<{ id: string }>; total: number }

      const unreadRes = await unreadCountGet(new Request('http://localhost/api/notifications/unread-count'))
      expect(unreadRes.status).toBe(200)
      const unreadBody = (await unreadRes.json()) as { unreadCount: number }
      return { listBody, unreadBody }
    }

    const preAUser1 = await queryRoute(tenantA, tenantA.userId)
    // User A1 visible unread before prune: aOldUnreadNoExpiry + aOldUnreadFutureExpiry (expired and push-only rows are hidden from in-app surfaces)
    expect(preAUser1.unreadBody.unreadCount).toBe(2)
    expect(preAUser1.listBody.items.map((item) => item.id)).toEqual(
      expect.arrayContaining([aOldRead, aOldActioned, aTenantWideOldRead, aOldUnreadNoExpiry, aOldUnreadFutureExpiry, aYoungRead]),
    )
    expect(preAUser1.listBody.items.map((item) => item.id)).not.toContain(aExpiredPastWindowUnread)
    expect(preAUser1.listBody.items.map((item) => item.id)).not.toContain(aYoungReadWithOldExpiry)
    expect(preAUser1.listBody.items.map((item) => item.id)).not.toContain(aOldUnreadExpiryInsideWindow)

    const preAUser2 = await queryRoute(tenantA, tenantA.secondUserId)
    expect(preAUser2.unreadBody.unreadCount).toBe(1)

    const preBUser1 = await queryRoute(tenantB, tenantB.userId)
    expect(preBUser1.unreadBody.unreadCount).toBe(1)
    expect(preBUser1.listBody.items.map((item) => item.id)).toEqual(
      expect.arrayContaining([bOldRead, bOldUnreadKept, bYoungActionedKept]),
    )
    expect(preBUser1.listBody.items.map((item) => item.id)).not.toContain(bExpiredPastWindowUnread)

    const preCUser1 = await queryRoute(tenantC, tenantC.userId)
    expect(preCUser1.unreadBody.unreadCount).toBe(1)
    expect(preCUser1.listBody.items.map((item) => item.id)).toEqual([cActiveUnread])

    // Confirm Tenant C's unread count is genuinely cached (returns cached value without hitting DB)
    const getSpy = jest.spyOn(cache, 'get')
    const cachedCBefore = await queryRoute(tenantC, tenantC.userId)
    expect(cachedCBefore.unreadBody.unreadCount).toBe(1)
    expect(getSpy).toHaveBeenCalled()

    // Execute retention pruner worker
    const result = await handleNotificationsRetentionPruneJob(
      makeJob({ module: NOTIFICATIONS_MODULE_ID }),
      makeWorkerContext(),
      { now: new Date(nowMs), continuationQueue: null, logReport: false },
    )

    expect(result).not.toBeNull()
    expect(result?.totalAffected).toBe(8)
    expect(result?.invalidatedScopeCount).toBe(3) // (tenantA, orgA), (tenantA, null), (tenantB, orgB)
    expect(deleteByTagsSpy).toHaveBeenCalledTimes(3)
    const invalidatedTags = deleteByTagsSpy.mock.calls.flatMap(([tags]) => tags)
    expect(invalidatedTags.some((tag) => tag.includes(tenantA.tenantId))).toBe(true)
    expect(invalidatedTags.some((tag) => tag.includes(tenantB.tenantId))).toBe(true)
    expect(invalidatedTags.some((tag) => tag.includes(tenantC.tenantId))).toBe(false)

    // Verify exact surviving notification rows in PostgreSQL
    const survivingIds = await readIds('notifications')
    expect(survivingIds).toEqual(
      [
        aOldUnreadNoExpiry,
        aOldUnreadFutureExpiry,
        aOldUnreadExpiryInsideWindow,
        aYoungRead,
        aPushOnlyOldUnread,
        aUser2ActiveUnread,
        bOldUnreadKept,
        bYoungActionedKept,
        cActiveUnread,
      ].sort(),
    )
    for (const deletedId of [
      aOldRead,
      aOldActioned,
      aOldDismissed,
      aTenantWideOldRead,
      aExpiredPastWindowUnread,
      aYoungReadWithOldExpiry,
      bOldRead,
      bExpiredPastWindowUnread,
    ]) {
      expect(survivingIds).not.toContain(deletedId)
    }

    // Verify unrelated delivery/catalogue objects are completely untouched
    expect(await readIds('notification_types')).toEqual(
      [tenantA.typeId, tenantB.typeId, tenantC.typeId].sort(),
    )
    expect(await readIds('notification_type_overrides')).toEqual(
      [tenantA.overrideId, tenantB.overrideId, tenantC.overrideId].sort(),
    )
    expect(await readIds('notification_preferences')).toEqual(
      [tenantA.preferenceId, tenantB.preferenceId, tenantC.preferenceId].sort(),
    )

    // Post-prune readback via cached HTTP routes immediately reflects fresh DB state (no stale cache)
    const postAUser1 = await queryRoute(tenantA, tenantA.userId)
    expect(postAUser1.unreadBody.unreadCount).toBe(2)
    expect(postAUser1.listBody.items.map((item) => item.id).sort()).toEqual(
      [
        aOldUnreadNoExpiry,
        aOldUnreadFutureExpiry,
        aYoungRead,
      ].sort(),
    )
    // Expired-inside-window and push-only unread rows remain preserved in DB but hidden from in-app list
    expect(postAUser1.listBody.items.map((item) => item.id)).not.toContain(aOldUnreadExpiryInsideWindow)
    expect(postAUser1.listBody.items.map((item) => item.id)).not.toContain(aPushOnlyOldUnread)

    const postAUser2 = await queryRoute(tenantA, tenantA.secondUserId)
    expect(postAUser2.unreadBody.unreadCount).toBe(1)
    expect(postAUser2.listBody.items.map((item) => item.id)).toEqual([aUser2ActiveUnread])

    const postBUser1 = await queryRoute(tenantB, tenantB.userId)
    expect(postBUser1.unreadBody.unreadCount).toBe(1)
    expect(postBUser1.listBody.items.map((item) => item.id).sort()).toEqual(
      [bOldUnreadKept, bYoungActionedKept].sort(),
    )

    // Direct NotificationService readback confirms active notifications and unread count
    const service = createNotificationService({
      em: em(),
      eventBus: { emit: async () => undefined },
      container: makeWorkerContext().container,
    })
    const pollA = await service.getPollData({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      organizationIds: [tenantA.organizationId],
      userId: tenantA.userId,
    })
    expect(pollA.unreadCount).toBe(2)
    expect(pollA.recent.map((item) => item.id).sort()).toEqual(
      [
        aOldUnreadNoExpiry,
        aOldUnreadFutureExpiry,
        aYoungRead,
      ].sort(),
    )

    // Idempotency: second run deletes 0 rows and triggers 0 cache invalidations
    deleteByTagsSpy.mockClear()
    const secondRun = await handleNotificationsRetentionPruneJob(
      makeJob({ module: NOTIFICATIONS_MODULE_ID }),
      makeWorkerContext(),
      { now: new Date(nowMs), continuationQueue: null, logReport: false },
    )
    expect(secondRun?.totalAffected).toBe(0)
    expect(secondRun?.invalidatedScopeCount).toBe(0)
    expect(deleteByTagsSpy).not.toHaveBeenCalled()
    expect(await readIds('notifications')).toEqual(survivingIds)
  })

  it('treats OM_NOTIFICATIONS_NOTIFICATIONS_RETENTION_DAYS=0 as opt-off without deleting or invalidating caches', async () => {
    const nowMs = Date.now()
    const pastWindow = new Date(nowMs - RETENTION_WINDOW_MS - HOUR_MS)
    const tenantA = await seedTenantDeliveryObjects('opt-off')

    const oldReadId = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'Old read while disabled',
      status: 'read',
      createdAt: pastWindow,
      readAt: pastWindow,
    })
    const expiredUnreadId = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'Expired unread while disabled',
      status: 'unread',
      createdAt: pastWindow,
      expiresAt: pastWindow,
    })

    const deleteByTagsSpy = jest.spyOn(cache, 'deleteByTags')
    process.env[NOTIFICATIONS_RETENTION_ENV_VAR] = '0'

    const result = await handleNotificationsRetentionPruneJob(
      makeJob({ module: NOTIFICATIONS_MODULE_ID }),
      makeWorkerContext(),
      { now: new Date(nowMs), continuationQueue: null, logReport: false },
    )

    expect(result?.totalAffected).toBe(0)
    expect(result?.results[0]?.disabled).toBe(true)
    expect(result?.invalidatedScopeCount).toBe(0)
    expect(deleteByTagsSpy).not.toHaveBeenCalled()
    expect(await readIds('notifications')).toEqual([oldReadId, expiredUnreadId].sort())

    // Default worker entry point also respects 0 opt-off and ignores unrelated module payloads
    await notificationsRetentionHandle(
      makeJob({ module: 'data_sync' }),
      makeWorkerContext(),
    )
    await notificationsRetentionHandle(
      makeJob({ module: NOTIFICATIONS_MODULE_ID }),
      makeWorkerContext(),
    )
    expect(await readIds('notifications')).toEqual([oldReadId, expiredUnreadId].sort())
  })

  it('queues one coalesced continuation when bounded batch cap is hit and drains remaining eligible rows on continuation', async () => {
    const nowMs = Date.now()
    const pastWindow = new Date(nowMs - RETENTION_WINDOW_MS - HOUR_MS)
    const tenantA = await seedTenantDeliveryObjects('cont')

    for (let i = 0; i < 5; i += 1) {
      await insertNotification({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        recipientUserId: tenantA.userId,
        title: `Old read #${i}`,
        status: 'read',
        createdAt: pastWindow,
        readAt: pastWindow,
      })
    }
    const keptUnreadId = await insertNotification({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      recipientUserId: tenantA.userId,
      title: 'Kept active unread',
      status: 'unread',
      createdAt: pastWindow,
    })

    const enqueued: Array<{ payload: RetentionPrunePayload; options: unknown }> = []
    const continuationQueue = {
      enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
        enqueued.push({ payload, options })
        return 'cont-job'
      },
    }

    const first = await handleNotificationsRetentionPruneJob(
      makeJob({ module: NOTIFICATIONS_MODULE_ID }),
      makeWorkerContext(),
      {
        now: new Date(nowMs),
        batchSize: 2,
        maxBatches: 1,
        continuationQueue,
        logReport: false,
      },
    )

    expect(first?.totalAffected).toBe(2)
    expect(first?.hasMore).toBe(true)
    expect(first?.continuationQueued).toBe(true)
    expect(first?.invalidatedScopeCount).toBe(1)
    expect(enqueued).toEqual([
      {
        payload: { module: NOTIFICATIONS_MODULE_ID },
        options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${NOTIFICATIONS_MODULE_ID}` } },
      },
    ])

    const second = await handleNotificationsRetentionPruneJob(
      makeJob(enqueued[0].payload),
      makeWorkerContext(),
      {
        now: new Date(nowMs),
        batchSize: 2,
        continuationQueue,
        logReport: false,
      },
    )

    expect(second?.totalAffected).toBe(3)
    expect(second?.hasMore).toBe(false)
    expect(second?.continuationQueued).toBe(false)
    expect(await readIds('notifications')).toEqual([keptUnreadId])
  })

  it('applies concurrent partial retention index migration up/down/up on real PostgreSQL 16 with valid pg_index entries', async () => {
    const f = fork()
    const upStatements = collectMigrationSql(Migration20261214235000_notifications_retention_indexes, 'up')
    const downStatements = collectMigrationSql(Migration20261214235000_notifications_retention_indexes, 'down')

    for (const stmt of downStatements) {
      await f.execute(stmt)
    }
    for (const stmt of upStatements) {
      await f.execute(stmt)
    }

    const indexRows = await f.execute<Array<{ indexname: string; indisvalid: boolean; indexdef: string }>>(
      `select c.relname as indexname, i.indisvalid, pg_get_indexdef(i.indexrelid) as indexdef
       from pg_index i
       join pg_class c on c.oid = i.indexrelid
       where c.relname in (?, 'notifications_expires_idx')
       order by c.relname asc`,
      [NOTIFICATIONS_RETENTION_INDEXES[0].name],
    )
    expect(indexRows).toHaveLength(2)
    for (const row of indexRows) {
      expect(row.indisvalid).toBe(true)
    }
    const resolvedIndex = indexRows.find(
      (row) => row.indexname === NOTIFICATIONS_RETENTION_INDEXES[0].name,
    )
    expect(resolvedIndex?.indexdef).toContain('created_at')
    expect(resolvedIndex?.indexdef).toContain('read')
    expect(resolvedIndex?.indexdef).toContain('actioned')
    expect(resolvedIndex?.indexdef).toContain('dismissed')

    // Re-running down + up stays idempotent and valid
    for (const stmt of downStatements) {
      await f.execute(stmt)
    }
    const afterDown = await f.execute<Array<{ indexname: string }>>(
      `select relname as indexname from pg_class where relname = ?`,
      [NOTIFICATIONS_RETENTION_INDEXES[0].name],
    )
    expect(afterDown).toHaveLength(0)

    for (const stmt of upStatements) {
      await f.execute(stmt)
    }
    const afterReUp = await f.execute<Array<{ indisvalid: boolean }>>(
      `select i.indisvalid
       from pg_index i
       join pg_class c on c.oid = i.indexrelid
       where c.relname = ?`,
      [NOTIFICATIONS_RETENTION_INDEXES[0].name],
    )
    expect(afterReUp).toEqual([{ indisvalid: true }])
  })

  it('setup.seedDefaults registers notifications:retention-prune omitting isEnabled and preserves an administratively disabled schedule', async () => {
    const schedules = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') {
          return {
            register: async (registration: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
              const existing = schedules.get(registration.id)
              const isEnabled = registration.isEnabled !== undefined
                ? registration.isEnabled
                : (existing?.isEnabled ?? true)
              schedules.set(registration.id, { ...registration, isEnabled })
            },
          }
        }
        if (name === 'eventBus') {
          return { emit: async () => undefined }
        }
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }

    const scheduleId = stableScheduleUuid(NOTIFICATIONS_RETENTION_SCHEDULE_KEY)
    await notificationsSetup.seedDefaults?.({
      container,
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)
    expect(schedules.get(scheduleId)?.isEnabled).toBe(true)

    schedules.get(scheduleId)!.isEnabled = false
    await notificationsSetup.seedDefaults?.({
      container,
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)
    expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
  })
})
