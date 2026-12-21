import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import type { createRequestContainer as CreateRequestContainerFn } from '@open-mercato/shared/lib/di/container'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import type { NotificationStatus } from '../data/entities'

export const integrationMeta = {
  dependsOnModules: ['notifications'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000

const test = base.extend<object, { appRuntime: typeof CreateRequestContainerFn }>({
  appRuntime: [
    async ({}, use) => {
      const [{ bootstrapFromAppRoot }, { createRequestContainer }] = await Promise.all([
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
          '@open-mercato/shared/lib/bootstrap/dynamicLoader',
        ),
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
          '@open-mercato/shared/lib/di/container',
        ),
      ])
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRequestContainer)
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

async function withEnvVars<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

type TenantFixture = {
  tenantId: string
  organizationId: string
  userId: string
  typeId: string
  overrideId: string
  preferenceId: string
}

function getEm(container: Awaited<ReturnType<typeof CreateRequestContainerFn>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

async function createTenantFixture(em: EntityManager, label: string): Promise<TenantFixture> {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const userId = randomUUID()
  const typeId = `tc.notifications.ret.${label}.${tenantId.slice(0, 8)}`
  const overrideId = randomUUID()
  const preferenceId = randomUUID()
  const now = new Date()
  const veryOld = new Date(now.getTime() - 180 * DAY_MS)

  await em.execute(
    `insert into tenants (id, name, is_active, created_at, updated_at)
     values (?, ?, true, ?, ?)`,
    [tenantId, `tc-notifications-ret-${label}-${tenantId.slice(0, 8)}`, now, now],
  )
  await em.execute(
    `insert into organizations
      (id, tenant_id, name, is_active, depth, ancestor_ids, child_ids, descendant_ids, created_at, updated_at)
     values (?, ?, ?, true, 0, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, ?, ?)`,
    [organizationId, tenantId, `tc-notifications-ret-org-${label}`, now, now],
  )
  await em.execute(
    `insert into users (id, tenant_id, organization_id, email, name, is_confirmed, kind, created_at, updated_at)
     values (?, ?, ?, ?, ?, true, 'human', ?, ?)`,
    [
      userId,
      tenantId,
      organizationId,
      `tc-notif-ret-${label}-${userId.slice(0, 8)}@example.invalid`,
      `Notif Ret ${label}`,
      now,
      now,
    ],
  )
  await em.execute(
    `insert into notification_types
      (id, tenant_id, label_key, description_key, category, silent, non_opt_out, created_at, updated_at)
     values (?, ?, ?, null, 'notifications', false, false, ?, ?)`,
    [typeId, tenantId, `${typeId}.label`, veryOld, veryOld],
  )
  await em.execute(
    `insert into notification_type_overrides
      (id, tenant_id, notification_type_id, channels, non_opt_out, created_at, updated_at)
     values (?, ?, ?, '["in_app","push"]'::jsonb, false, ?, ?)`,
    [overrideId, tenantId, typeId, veryOld, veryOld],
  )
  await em.execute(
    `insert into notification_preferences
      (id, tenant_id, user_id, notification_type_id, channel, enabled, created_at, updated_at)
     values (?, ?, ?, ?, 'in_app', true, ?, ?)`,
    [preferenceId, tenantId, userId, typeId, veryOld, veryOld],
  )

  return { tenantId, organizationId, userId, typeId, overrideId, preferenceId }
}

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof CreateRequestContainerFn>>,
  fixtures: TenantFixture[],
): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const placeholders = tenantIds.map(() => '?').join(', ')
  const em = getEm(container)
  await em.execute(`delete from notifications where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from notification_preferences where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from notification_type_overrides where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from notification_types where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from users where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from organizations where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from tenants where id in (${placeholders})`, tenantIds)
}

async function insertNotification(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string | null
    recipientUserId: string
    type: string
    title: string
    status: NotificationStatus
    createdAt: Date
    readAt?: Date | null
    actionedAt?: Date | null
    dismissedAt?: Date | null
    expiresAt?: Date | null
    channels?: string[] | null
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into notifications
      (id, recipient_user_id, type, title, severity, status, channels,
       created_at, read_at, actioned_at, dismissed_at, expires_at, tenant_id, organization_id)
     values (?, ?, ?, ?, 'info', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.recipientUserId,
      input.type,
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

async function readScopedIds(
  em: EntityManager,
  table: 'notifications' | 'notification_types' | 'notification_type_overrides' | 'notification_preferences',
  tenantIds: string[],
): Promise<string[]> {
  const placeholders = tenantIds.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ id: string }>>(
    `select id from ${table} where tenant_id in (${placeholders}) order by id asc`,
    tenantIds,
  )
  return rows.map((row) => row.id)
}

function makeWorkerJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-notifications-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof CreateRequestContainerFn>>) {
  return {
    jobId: `tc-notifications-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    container,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-NOTIFICATIONS-RET-001: operational notifications retention pruner', () => {
  test('prunes old resolved and expired-past-window notifications across two tenants, keeps unread/young and delivery objects, invalidates caches, preserves visible active readback, and is idempotent', async ({ appRuntime }) => {
    const container = await appRuntime()
    const [
      cacheMod,
      crudCacheMod,
      retentionMod,
      notificationServiceMod,
      routeHelpersMod,
      workerModule,
    ] = await Promise.all([
      importFromAppRuntime<typeof import('@open-mercato/cache')>('@open-mercato/cache'),
      importFromAppRuntime<typeof import('@open-mercato/shared/lib/crud/cache')>(
        '@open-mercato/shared/lib/crud/cache',
      ),
      importFromAppRuntime<typeof import('../lib/retention')>(
        '@open-mercato/core/modules/notifications/lib/retention',
      ),
      importFromAppRuntime<typeof import('../lib/notificationService')>(
        '@open-mercato/core/modules/notifications/lib/notificationService',
      ),
      importFromAppRuntime<typeof import('../lib/routeHelpers')>(
        '@open-mercato/core/modules/notifications/lib/routeHelpers',
      ),
      importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/notifications/workers/retention-prune',
      ),
    ])
    const { runWithCacheTenant } = cacheMod
    const { buildCollectionTags, isCrudCacheEnabled, resolveCrudCache } = crudCacheMod
    const {
      DEFAULT_NOTIFICATIONS_RETENTION_DAYS,
      NOTIFICATIONS_MODULE_ID,
      NOTIFICATIONS_RETENTION_ENV_VAR,
    } = retentionMod
    const { createNotificationService } = notificationServiceMod
    const { NOTIFICATION_RESOURCE_KIND } = routeHelpersMod
    const RETENTION_WINDOW_MS = DEFAULT_NOTIFICATIONS_RETENTION_DAYS * DAY_MS

    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const pastWindow = new Date(now - RETENTION_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - RETENTION_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 180 * DAY_MS)
    const futureExpiry = new Date(now + 10 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'a')
      const tenantB = await createTenantFixture(seedEm, 'b')
      fixtures.push(tenantA, tenantB)

      const aOldRead = await insertNotification(seedEm, {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        recipientUserId: tenantA.userId,
        type: tenantA.typeId,
        title: 'Tenant A old read',
        status: 'read',
        createdAt: pastWindow,
        readAt: pastWindow,
      })
      const aOldActioned = await insertNotification(seedEm, {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        recipientUserId: tenantA.userId,
        type: tenantA.typeId,
        title: 'Tenant A old actioned',
        status: 'actioned',
        createdAt: pastWindow,
        actionedAt: pastWindow,
      })
      const aOldDismissed = await insertNotification(seedEm, {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        recipientUserId: tenantA.userId,
        type: tenantA.typeId,
        title: 'Tenant A old dismissed',
        status: 'dismissed',
        createdAt: pastWindow,
        dismissedAt: pastWindow,
      })
      const aExpiredUnread = await insertNotification(seedEm, {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        recipientUserId: tenantA.userId,
        type: tenantA.typeId,
        title: 'Tenant A expired unread',
        status: 'unread',
        createdAt: veryOld,
        expiresAt: pastWindow,
      })
      const aOldUnreadKept = await insertNotification(seedEm, {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        recipientUserId: tenantA.userId,
        type: tenantA.typeId,
        title: 'Tenant A old unread not expired',
        status: 'unread',
        createdAt: veryOld,
        expiresAt: null,
      })
      const aOldUnreadFutureExpiryKept = await insertNotification(seedEm, {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        recipientUserId: tenantA.userId,
        type: tenantA.typeId,
        title: 'Tenant A old unread future expiry',
        status: 'unread',
        createdAt: veryOld,
        expiresAt: futureExpiry,
      })
      const aYoungReadKept = await insertNotification(seedEm, {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        recipientUserId: tenantA.userId,
        type: tenantA.typeId,
        title: 'Tenant A young read',
        status: 'read',
        createdAt: insideWindow,
        readAt: insideWindow,
      })

      const bOldRead = await insertNotification(seedEm, {
        tenantId: tenantB.tenantId,
        organizationId: tenantB.organizationId,
        recipientUserId: tenantB.userId,
        type: tenantB.typeId,
        title: 'Tenant B old read',
        status: 'read',
        createdAt: pastWindow,
        readAt: pastWindow,
      })
      const bExpiredUnread = await insertNotification(seedEm, {
        tenantId: tenantB.tenantId,
        organizationId: tenantB.organizationId,
        recipientUserId: tenantB.userId,
        type: tenantB.typeId,
        title: 'Tenant B expired unread',
        status: 'unread',
        createdAt: veryOld,
        expiresAt: pastWindow,
      })
      const bOldUnreadKept = await insertNotification(seedEm, {
        tenantId: tenantB.tenantId,
        organizationId: tenantB.organizationId,
        recipientUserId: tenantB.userId,
        type: tenantB.typeId,
        title: 'Tenant B old unread not expired',
        status: 'unread',
        createdAt: veryOld,
      })
      const bYoungActionedKept = await insertNotification(seedEm, {
        tenantId: tenantB.tenantId,
        organizationId: tenantB.organizationId,
        recipientUserId: tenantB.userId,
        type: tenantB.typeId,
        title: 'Tenant B young actioned',
        status: 'actioned',
        createdAt: insideWindow,
        actionedAt: insideWindow,
      })

      // Seed tagged cache entries when CRUD cache is active so we verify eviction
      const cache: CacheStrategy | null = isCrudCacheEnabled()
        ? resolveCrudCache(container as unknown as Parameters<typeof resolveCrudCache>[0])
        : null
      const cacheProbeKeyA = `tc-notif-ret-probe:${tenantA.tenantId}:${randomUUID()}`
      const cacheProbeKeyB = `tc-notif-ret-probe:${tenantB.tenantId}:${randomUUID()}`
      if (cache) {
        await runWithCacheTenant(tenantA.tenantId, () =>
          cache.set(cacheProbeKeyA, { stale: true }, {
            ttl: 60_000,
            tags: buildCollectionTags(NOTIFICATION_RESOURCE_KIND, tenantA.tenantId, [tenantA.organizationId, null]),
          }),
        )
        await runWithCacheTenant(tenantB.tenantId, () =>
          cache.set(cacheProbeKeyB, { stale: true }, {
            ttl: 60_000,
            tags: buildCollectionTags(NOTIFICATION_RESOURCE_KIND, tenantB.tenantId, [tenantB.organizationId, null]),
          }),
        )
      }

      const firstRun = await withEnvVars(
        { [NOTIFICATIONS_RETENTION_ENV_VAR]: undefined },
        () =>
          workerModule.handleNotificationsRetentionPruneJob(
            makeWorkerJob({ module: NOTIFICATIONS_MODULE_ID }),
            makeWorkerContext(container),
            { now: new Date(now), continuationQueue: null, logReport: false },
          ),
      )

      expect(firstRun).not.toBeNull()
      expect(firstRun?.totalAffected).toBeGreaterThanOrEqual(6)

      const tenantIds = [tenantA.tenantId, tenantB.tenantId]
      const checkEm = getEm(container)
      const remaining = await readScopedIds(checkEm, 'notifications', tenantIds)
      expect(remaining).toEqual(
        [
          aOldUnreadKept,
          aOldUnreadFutureExpiryKept,
          aYoungReadKept,
          bOldUnreadKept,
          bYoungActionedKept,
        ].sort(),
      )
      for (const prunedId of [aOldRead, aOldActioned, aOldDismissed, aExpiredUnread, bOldRead, bExpiredUnread]) {
        expect(remaining).not.toContain(prunedId)
      }

      // Unrelated delivery objects remain intact
      expect(await readScopedIds(checkEm, 'notification_types', tenantIds)).toEqual(
        [tenantA.typeId, tenantB.typeId].sort(),
      )
      expect(await readScopedIds(checkEm, 'notification_type_overrides', tenantIds)).toEqual(
        [tenantA.overrideId, tenantB.overrideId].sort(),
      )
      expect(await readScopedIds(checkEm, 'notification_preferences', tenantIds)).toEqual(
        [tenantA.preferenceId, tenantB.preferenceId].sort(),
      )

      // Tagged cache entries were evicted when CRUD cache is active
      if (cache) {
        expect(await runWithCacheTenant(tenantA.tenantId, () => cache.get(cacheProbeKeyA))).toBeNull()
        expect(await runWithCacheTenant(tenantB.tenantId, () => cache.get(cacheProbeKeyB))).toBeNull()
      }

      // Active visible readback through NotificationService
      const notificationService = createNotificationService({
        em: container.resolve<EntityManager>('em'),
        eventBus: { emit: async () => undefined },
        container,
      })
      const pollA = await notificationService.getPollData({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        organizationIds: [tenantA.organizationId],
        userId: tenantA.userId,
      })
      expect(pollA.unreadCount).toBe(2)
      expect(pollA.recent.map((item) => item.id).sort()).toEqual(
        [aOldUnreadKept, aOldUnreadFutureExpiryKept, aYoungReadKept].sort(),
      )

      const pollB = await notificationService.getPollData({
        tenantId: tenantB.tenantId,
        organizationId: tenantB.organizationId,
        organizationIds: [tenantB.organizationId],
        userId: tenantB.userId,
      })
      expect(pollB.unreadCount).toBe(1)
      expect(pollB.recent.map((item) => item.id).sort()).toEqual(
        [bOldUnreadKept, bYoungActionedKept].sort(),
      )

      // Idempotent second run changes nothing
      const secondRun = await withEnvVars(
        { [NOTIFICATIONS_RETENTION_ENV_VAR]: undefined },
        () =>
          workerModule.handleNotificationsRetentionPruneJob(
            makeWorkerJob({ module: NOTIFICATIONS_MODULE_ID }),
            makeWorkerContext(container),
            { now: new Date(now), continuationQueue: null, logReport: false },
          ),
      )
      expect(secondRun?.totalAffected).toBe(0)
      expect(await readScopedIds(getEm(container), 'notifications', tenantIds)).toEqual(remaining)
    } finally {
      await cleanupFixtures(container, fixtures)
      await container.dispose?.()
    }
  })

  test('disables pruning when OM_NOTIFICATIONS_NOTIFICATIONS_RETENTION_DAYS=0 and preserves disabled schedule in setup.seedDefaults', async ({ appRuntime }) => {
    const container = await appRuntime()
    const [retentionMod, workerModule, setupModule] = await Promise.all([
      importFromAppRuntime<typeof import('../lib/retention')>(
        '@open-mercato/core/modules/notifications/lib/retention',
      ),
      importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/notifications/workers/retention-prune',
      ),
      importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/notifications/setup',
      ),
    ])
    const {
      DEFAULT_NOTIFICATIONS_RETENTION_DAYS,
      NOTIFICATIONS_MODULE_ID,
      NOTIFICATIONS_RETENTION_ENV_VAR,
      NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
    } = retentionMod
    const RETENTION_WINDOW_MS = DEFAULT_NOTIFICATIONS_RETENTION_DAYS * DAY_MS

    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const pastWindow = new Date(now - RETENTION_WINDOW_MS - HOUR_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'zero')
      fixtures.push(tenantA)

      const oldReadId = await insertNotification(seedEm, {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        recipientUserId: tenantA.userId,
        type: tenantA.typeId,
        title: 'Old read with opt-off',
        status: 'read',
        createdAt: pastWindow,
        readAt: pastWindow,
      })
      const expiredUnreadId = await insertNotification(seedEm, {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        recipientUserId: tenantA.userId,
        type: tenantA.typeId,
        title: 'Expired unread with opt-off',
        status: 'unread',
        createdAt: pastWindow,
        expiresAt: pastWindow,
      })

      const disabledRun = await withEnvVars(
        { [NOTIFICATIONS_RETENTION_ENV_VAR]: '0' },
        () =>
          workerModule.handleNotificationsRetentionPruneJob(
            makeWorkerJob({ module: NOTIFICATIONS_MODULE_ID }),
            makeWorkerContext(container),
            { now: new Date(now), continuationQueue: null, logReport: false },
          ),
      )

      expect(disabledRun?.totalAffected).toBe(0)
      expect(disabledRun?.results[0]?.disabled).toBe(true)
      expect(await readScopedIds(getEm(container), 'notifications', [tenantA.tenantId])).toEqual(
        [oldReadId, expiredUnreadId].sort(),
      )

      const schedules = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
      const fakeContainer = {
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
          if (name === 'eventBus') return { emit: async () => undefined }
          throw new Error(`[internal] unexpected resolve(${name})`)
        },
      }
      const scheduleId = stableScheduleUuid(NOTIFICATIONS_RETENTION_SCHEDULE_KEY)
      await setupModule.setup.seedDefaults?.({
        container: fakeContainer,
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
      } as never)
      expect(schedules.get(scheduleId)?.isEnabled).toBe(true)

      schedules.get(scheduleId)!.isEnabled = false
      await setupModule.setup.seedDefaults?.({
        container: fakeContainer,
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
      } as never)
      expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
    } finally {
      await cleanupFixtures(container, fixtures)
      await container.dispose?.()
    }
  })
})
