import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import type { PushDeliveryStatus } from '../data/entities'
import { getPushStubAdapter, PUSH_STUB_PROVIDER_KEY } from '../lib/push-stub-adapter'

export const integrationMeta = {
  dependsOnModules: ['push_notifications', 'devices', 'communication_channels'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(appDir, '.env') })
}

const ENV_VAR = 'OM_PUSH_NOTIFICATIONS_PUSH_NOTIFICATION_DELIVERIES_RETENTION_DAYS'
const SCHEDULE_KEY = 'push_notifications:retention-prune'
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [
    async ({}, use) => {
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRequestContainer)
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

type PgClient = InstanceType<typeof Client>

async function withDatabase<T>(run: (client: PgClient) => Promise<T>): Promise<T> {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw new Error('[internal] DATABASE_URL is required for TC-PUSH-NOTIFICATIONS-RET-001')
  }
  const client = new Client({ connectionString })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

async function withEnvVar<T>(
  name: string,
  value: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
}

type TenantFixture = {
  tenantId: string
  organizationId: string
  userId: string
  deviceId: string
  channelId: string
  syntheticToken: string
}

async function createTenantFixture(client: PgClient, label: string): Promise<TenantFixture> {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const userId = randomUUID()
  const deviceId = randomUUID()
  const channelId = randomUUID()
  const now = new Date()
  const syntheticToken = `synthetic-push-token-${label}-${randomUUID().slice(0, 8)}`

  await client.query(
    `insert into user_devices
       (id, tenant_id, organization_id, user_id, device_id, platform, push_token, push_provider, push_token_updated_at, last_seen_at, created_at, updated_at)
     values ($1, $2, $3, $4, $5, 'ios', $6, $7, $8, $8, $8, $8)`,
    [
      deviceId,
      tenantId,
      organizationId,
      userId,
      `syn-device-${label}-${deviceId.slice(0, 8)}`,
      syntheticToken,
      PUSH_STUB_PROVIDER_KEY,
      now,
    ],
  )

  await client.query(
    `insert into communication_channels
       (id, provider_key, channel_type, display_name, is_active, is_primary, visibility, status, tenant_id, organization_id, created_at, updated_at)
     values ($1, $2, 'push', $3, true, false, 'shared', 'connected', $4, $5, $6, $6)`,
    [channelId, PUSH_STUB_PROVIDER_KEY, `Synthetic Push ${label}`, tenantId, organizationId, now],
  )

  return { tenantId, organizationId, userId, deviceId, channelId, syntheticToken }
}

async function cleanupFixtures(fixtures: TenantFixture[]): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const deviceIds = fixtures.map((f) => f.deviceId)
  const channelIds = fixtures.map((f) => f.channelId)

  await withDatabase(async (client) => {
    await client.query('delete from push_notification_deliveries where tenant_id = any($1::uuid[])', [tenantIds])
    await client.query('delete from user_devices where id = any($1::uuid[])', [deviceIds])
    await client.query('delete from communication_channels where id = any($1::uuid[])', [channelIds])
  })
}

async function insertDelivery(
  client: PgClient,
  input: {
    tenantId: string
    organizationId: string | null
    userId: string
    userDeviceId: string
    tokenSnapshot: string
    status: PushDeliveryStatus
    attempts?: number
    lastError?: string | null
    createdAt?: Date
    sentAt?: Date | null
    nextRetryAt?: Date | null
    updatedAt: Date
  },
): Promise<string> {
  const id = randomUUID()
  const createdAt = input.createdAt ?? input.updatedAt
  await client.query(
    `insert into push_notification_deliveries
       (id, tenant_id, organization_id, notification_id, notification_type_id, user_device_id, user_id,
        provider, token_snapshot, silent, status, attempts, last_error, payload, provider_response,
        created_at, sent_at, next_retry_at, updated_at)
     values ($1, $2, $3, null, 'orders.shipped', $4, $5, $6, $7, false, $8, $9, $10, $11::jsonb, null, $12, $13, $14, $15)`,
    [
      id,
      input.tenantId,
      input.organizationId,
      input.userDeviceId,
      input.userId,
      PUSH_STUB_PROVIDER_KEY,
      input.tokenSnapshot.slice(-8),
      input.status,
      input.attempts ?? 0,
      input.lastError ?? null,
      JSON.stringify({ title: 'Synthetic Push', body: 'Retention fixture', data: { fixture: true } }),
      createdAt,
      input.sentAt ?? null,
      input.nextRetryAt ?? null,
      input.updatedAt,
    ],
  )
  return id
}

async function readDeliveryRows(
  tenantIds: string[],
): Promise<Array<{ id: string; tenant_id: string; status: string; attempts: number; next_retry_at: Date | null }>> {
  return withDatabase(async (client) => {
    const res = await client.query<{
      id: string
      tenant_id: string
      status: string
      attempts: number
      next_retry_at: Date | null
    }>(
      `select id, tenant_id, status, attempts, next_retry_at
         from push_notification_deliveries
        where tenant_id = any($1::uuid[])
        order by id asc`,
      [tenantIds],
    )
    return res.rows
  })
}

function makeWorkerJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-push-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-push-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-PUSH-NOTIFICATIONS-RET-001: operational push notification delivery retention pruner', () => {
  test('prunes all old terminal statuses across two tenants, preserves young, pending/retryable, and live sending rows, supports live delivery completion, and stays idempotent', async ({ appRuntime }) => {
    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const pastWindow = new Date(now - 30 * DAY_MS - HOUR_MS)
    const olderStill = new Date(now - 45 * DAY_MS)
    const insideWindow = new Date(now - 30 * DAY_MS + HOUR_MS)
    const futureRetry = new Date(now + 10 * 60_000)

    try {
      const seeded = await withDatabase(async (client) => {
        const tenantA = await createTenantFixture(client, 'a')
        const tenantB = await createTenantFixture(client, 'b')
        fixtures.push(tenantA, tenantB)

        const seedForTenant = async (fixture: TenantFixture) => {
          // Old terminal rows (strictly past 30-day updated_at cutoff) -> MUST be pruned.
          const oldSent = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'sent',
            attempts: 1,
            sentAt: pastWindow,
            updatedAt: pastWindow,
          })
          const oldFailed = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'failed',
            attempts: 1,
            lastError: 'device_unregistered',
            updatedAt: pastWindow,
          })
          const oldSkipped = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'skipped',
            attempts: 1,
            lastError: 'device_unavailable',
            updatedAt: pastWindow,
          })
          const oldExpired = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'expired',
            attempts: 3,
            lastError: 'send_timeout',
            updatedAt: pastWindow,
          })

          // Young terminal rows (updated_at inside 30-day window) -> MUST be kept.
          // Includes old created_at/sent_at with young updated_at to prove updated_at is the anchor.
          const youngSentOldCreated = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'sent',
            attempts: 1,
            createdAt: olderStill,
            sentAt: olderStill,
            updatedAt: insideWindow,
          })
          const youngFailed = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'failed',
            attempts: 1,
            lastError: 'no_adapter',
            updatedAt: insideWindow,
          })
          const youngSkipped = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'skipped',
            attempts: 1,
            lastError: 'device_unavailable',
            updatedAt: insideWindow,
          })
          const youngExpired = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'expired',
            attempts: 3,
            lastError: 'send_timeout',
            updatedAt: insideWindow,
          })

          // Non-terminal rows even past 30-day window -> MUST be kept.
          const pendingFresh = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'pending',
            attempts: 0,
            updatedAt: olderStill,
          })
          const pendingRetryable = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'pending',
            attempts: 1,
            lastError: 'provider_transient_503',
            nextRetryAt: futureRetry,
            updatedAt: olderStill,
          })
          const sendingInFlight = await insertDelivery(client, {
            tenantId: fixture.tenantId,
            organizationId: fixture.organizationId,
            userId: fixture.userId,
            userDeviceId: fixture.deviceId,
            tokenSnapshot: fixture.syntheticToken,
            status: 'sending',
            attempts: 1,
            updatedAt: olderStill,
          })

          return {
            fixture,
            deletedIds: [oldSent, oldFailed, oldSkipped, oldExpired],
            keptIds: [
              youngSentOldCreated,
              youngFailed,
              youngSkipped,
              youngExpired,
              pendingFresh,
              pendingRetryable,
              sendingInFlight,
            ],
            pendingRetryable,
            sendingInFlight,
          }
        }

        return {
          a: await seedForTenant(tenantA),
          b: await seedForTenant(tenantB),
        }
      })

      const retentionWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/push_notifications/workers/retention-prune',
      )
      const deliveryLib = await importFromAppRuntime<typeof import('../lib/push-delivery')>(
        '@open-mercato/core/modules/push_notifications/lib/push-delivery',
      )

      const tenantIds = [seeded.a.fixture.tenantId, seeded.b.fixture.tenantId]

      await withEnvVar(ENV_VAR, undefined, async () => {
        const container = await appRuntime()
        const ctx = makeWorkerContext(container)

        // Cross-module payload isolation: another module's job must leave all 22 rows untouched.
        await retentionWorker.default(makeWorkerJob({ module: 'webhooks' }), ctx)
        await retentionWorker.default(makeWorkerJob({ module: 'auth' }), ctx)
        expect(await readDeliveryRows(tenantIds)).toHaveLength(22)

        // Run push_notifications retention pruner.
        await retentionWorker.default(makeWorkerJob({ module: 'push_notifications' }), ctx)

        const expectedKept = [...seeded.a.keptIds, ...seeded.b.keptIds].sort()
        const remaining = await readDeliveryRows(tenantIds)
        expect(remaining.map((r) => r.id)).toEqual(expectedKept)

        // Live in-flight check: surviving retryable pending deliveries in both tenants can still
        // be claimed and sent through the real delivery pipeline using the synthetic stub adapter.
        const stubAdapter = getPushStubAdapter()
        const resolveWithStub = <T = unknown>(name: string): T => {
          if (name === 'channelAdapterRegistry') {
            return { get: (key: string) => (key === PUSH_STUB_PROVIDER_KEY ? stubAdapter : undefined) } as unknown as T
          }
          return container.resolve<T>(name)
        }

        const em = container.resolve<EntityManager>('em')
        const sentA = await deliveryLib.processPushDeliveryJob(
          em.fork(),
          {
            deliveryId: seeded.a.pendingRetryable,
            tenantId: seeded.a.fixture.tenantId,
            organizationId: seeded.a.fixture.organizationId,
          },
          resolveWithStub,
        )
        const sentB = await deliveryLib.processPushDeliveryJob(
          em.fork(),
          {
            deliveryId: seeded.b.pendingRetryable,
            tenantId: seeded.b.fixture.tenantId,
            organizationId: seeded.b.fixture.organizationId,
          },
          resolveWithStub,
        )
        expect(sentA).toEqual({ status: 'sent', deliveryId: seeded.a.pendingRetryable })
        expect(sentB).toEqual({ status: 'sent', deliveryId: seeded.b.pendingRetryable })

        const afterLiveSend = new Map((await readDeliveryRows(tenantIds)).map((r) => [r.id, r]))
        expect(afterLiveSend.get(seeded.a.pendingRetryable)).toMatchObject({
          status: 'sent',
          attempts: 2,
          next_retry_at: null,
        })
        expect(afterLiveSend.get(seeded.b.pendingRetryable)).toMatchObject({
          status: 'sent',
          attempts: 2,
          next_retry_at: null,
        })
        expect(afterLiveSend.get(seeded.a.sendingInFlight)?.status).toBe('sending')
        expect(afterLiveSend.get(seeded.b.sendingInFlight)?.status).toBe('sending')

        // Second run (with scheduler envelope fields) must be a no-op.
        const rerun = await retentionWorker.handlePushNotificationsRetentionPruneJob(
          makeWorkerJob({
            module: 'push_notifications',
            tenantId: null,
            organizationId: null,
            _idempotencyKey: `sched-push-${randomUUID()}`,
          }),
          ctx,
          { continuationQueue: null, logReport: false },
        )
        expect(rerun?.totalAffected).toBe(0)
        expect((await readDeliveryRows(tenantIds)).map((r) => r.id)).toEqual(expectedKept)
      })
    } finally {
      await cleanupFixtures(fixtures)
    }
  })

  test('setting env var to 0 disables pruning across both tenants', async ({ appRuntime }) => {
    const fixtures: TenantFixture[] = []
    const veryOld = new Date(Date.now() - 60 * DAY_MS)

    try {
      const seeded = await withDatabase(async (client) => {
        const tenantA = await createTenantFixture(client, 'opt-a')
        const tenantB = await createTenantFixture(client, 'opt-b')
        fixtures.push(tenantA, tenantB)

        const ids = [
          await insertDelivery(client, {
            tenantId: tenantA.tenantId,
            organizationId: tenantA.organizationId,
            userId: tenantA.userId,
            userDeviceId: tenantA.deviceId,
            tokenSnapshot: tenantA.syntheticToken,
            status: 'sent',
            updatedAt: veryOld,
          }),
          await insertDelivery(client, {
            tenantId: tenantA.tenantId,
            organizationId: tenantA.organizationId,
            userId: tenantA.userId,
            userDeviceId: tenantA.deviceId,
            tokenSnapshot: tenantA.syntheticToken,
            status: 'expired',
            updatedAt: veryOld,
          }),
          await insertDelivery(client, {
            tenantId: tenantB.tenantId,
            organizationId: tenantB.organizationId,
            userId: tenantB.userId,
            userDeviceId: tenantB.deviceId,
            tokenSnapshot: tenantB.syntheticToken,
            status: 'failed',
            updatedAt: veryOld,
          }),
          await insertDelivery(client, {
            tenantId: tenantB.tenantId,
            organizationId: tenantB.organizationId,
            userId: tenantB.userId,
            userDeviceId: tenantB.deviceId,
            tokenSnapshot: tenantB.syntheticToken,
            status: 'skipped',
            updatedAt: veryOld,
          }),
        ].sort()

        return { tenantIds: [tenantA.tenantId, tenantB.tenantId], ids }
      })

      const retentionWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/push_notifications/workers/retention-prune',
      )

      await withEnvVar(ENV_VAR, '0', async () => {
        const container = await appRuntime()
        const ctx = makeWorkerContext(container)

        const result = await retentionWorker.handlePushNotificationsRetentionPruneJob(
          makeWorkerJob({ module: 'push_notifications' }),
          ctx,
          { continuationQueue: null, logReport: false },
        )

        expect(result?.results[0]?.disabled).toBe(true)
        expect(result?.totalAffected).toBe(0)
        expect((await readDeliveryRows(seeded.tenantIds)).map((r) => r.id)).toEqual(seeded.ids)
      })
    } finally {
      await cleanupFixtures(fixtures)
    }
  })

  test('bounded batching drains across coalesced continuation payloads while preserving live in-flight rows', async ({ appRuntime }) => {
    const fixtures: TenantFixture[] = []
    const oldAt = new Date(Date.now() - 40 * DAY_MS)

    try {
      const seeded = await withDatabase(async (client) => {
        const tenantA = await createTenantFixture(client, 'batch-a')
        const tenantB = await createTenantFixture(client, 'batch-b')
        fixtures.push(tenantA, tenantB)

        const statuses: PushDeliveryStatus[] = ['sent', 'failed', 'skipped', 'expired']
        for (let i = 0; i < 3; i += 1) {
          await insertDelivery(client, {
            tenantId: tenantA.tenantId,
            organizationId: tenantA.organizationId,
            userId: tenantA.userId,
            userDeviceId: tenantA.deviceId,
            tokenSnapshot: tenantA.syntheticToken,
            status: statuses[i % statuses.length],
            updatedAt: oldAt,
          })
        }
        for (let i = 0; i < 2; i += 1) {
          await insertDelivery(client, {
            tenantId: tenantB.tenantId,
            organizationId: tenantB.organizationId,
            userId: tenantB.userId,
            userDeviceId: tenantB.deviceId,
            tokenSnapshot: tenantB.syntheticToken,
            status: statuses[(i + 1) % statuses.length],
            updatedAt: oldAt,
          })
        }

        const livePending = await insertDelivery(client, {
          tenantId: tenantA.tenantId,
          organizationId: tenantA.organizationId,
          userId: tenantA.userId,
          userDeviceId: tenantA.deviceId,
          tokenSnapshot: tenantA.syntheticToken,
          status: 'pending',
          updatedAt: oldAt,
        })
        const liveSending = await insertDelivery(client, {
          tenantId: tenantB.tenantId,
          organizationId: tenantB.organizationId,
          userId: tenantB.userId,
          userDeviceId: tenantB.deviceId,
          tokenSnapshot: tenantB.syntheticToken,
          status: 'sending',
          updatedAt: oldAt,
        })

        return {
          tenantIds: [tenantA.tenantId, tenantB.tenantId],
          liveIds: [livePending, liveSending].sort(),
        }
      })

      const retentionWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/push_notifications/workers/retention-prune',
      )

      await withEnvVar(ENV_VAR, '30', async () => {
        const container = await appRuntime()
        const ctx = makeWorkerContext(container)

        const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
        const continuationQueue = {
          enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
            queued.push({ payload, options })
          },
        }

        const first = await retentionWorker.handlePushNotificationsRetentionPruneJob(
          makeWorkerJob({ module: 'push_notifications' }),
          ctx,
          { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
        )
        expect(first?.hasMore).toBe(true)
        expect(first?.continuationQueued).toBe(true)
        expect(queued).toEqual([
          {
            payload: { module: 'push_notifications' },
            options: { coalesce: { key: 'retention-prune:push_notifications' } },
          },
        ])

        let rounds = 1
        while (queued.length > 0 && rounds < 10) {
          const next = queued.shift()!
          rounds += 1
          await retentionWorker.handlePushNotificationsRetentionPruneJob(
            makeWorkerJob(next.payload),
            ctx,
            { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
          )
        }

        expect(queued).toHaveLength(0)
        expect((await readDeliveryRows(seeded.tenantIds)).map((r) => r.id)).toEqual(seeded.liveIds)
      })
    } finally {
      await cleanupFixtures(fixtures)
    }
  })

  test('setup.seedDefaults registers system schedule for push_notifications and preserves administrator disabled state', async ({ appRuntime }) => {
    const container = await appRuntime()
    test.skip(
      typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService'),
      'schedulerService is not registered in this app runtime',
    )

    const retentionScheduleId = stableScheduleUuid(SCHEDULE_KEY)
    const tenant1 = randomUUID()
    const tenant2 = randomUUID()
    const reclaimScheduleIds = [
      stableScheduleUuid(`push_notifications:reclaim-stuck:${tenant1}`),
      stableScheduleUuid(`push_notifications:reclaim-stuck:${tenant2}`),
    ]

    type ScheduleRow = {
      id: string
      scope_type: string
      schedule_type: string
      schedule_value: string
      timezone: string
      target_queue: string | null
      target_payload: Record<string, unknown> | null
      source_module: string | null
      is_enabled: boolean
    }

    const beforeRetention = await withDatabase(async (client) => {
      const res = await client.query<ScheduleRow>(
        `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
           from scheduled_jobs where id = $1`,
        [retentionScheduleId],
      )
      return res.rows[0] ?? null
    })

    try {
      const pushSetup = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/push_notifications/setup',
      )

      await pushSetup.setup.seedDefaults?.({
        container,
        em: container.resolve('em'),
        tenantId: tenant1,
        organizationId: randomUUID(),
      })

      const registered = await withDatabase(async (client) => {
        const res = await client.query<ScheduleRow>(
          `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
             from scheduled_jobs where id = $1`,
          [retentionScheduleId],
        )
        return res.rows[0] ?? null
      })

      expect(registered).toMatchObject({
        id: retentionScheduleId,
        scope_type: 'system',
        schedule_type: 'cron',
        schedule_value: '0 3 * * *',
        timezone: 'UTC',
        target_queue: RETENTION_PRUNE_QUEUE,
        target_payload: { module: 'push_notifications' },
        source_module: 'push_notifications',
      })

      // Simulate administrator disabling the retention schedule.
      await withDatabase(async (client) => {
        await client.query('update scheduled_jobs set is_enabled = false where id = $1', [retentionScheduleId])
      })

      await pushSetup.setup.seedDefaults?.({
        container,
        em: container.resolve('em'),
        tenantId: tenant2,
        organizationId: randomUUID(),
      })

      const afterRerun = await withDatabase(async (client) => {
        const res = await client.query<{ is_enabled: boolean }>(
          'select is_enabled from scheduled_jobs where id = $1',
          [retentionScheduleId],
        )
        return res.rows[0]?.is_enabled
      })

      expect(afterRerun).toBe(false)
    } finally {
      await withDatabase(async (client) => {
        await client.query('delete from scheduled_jobs where id = any($1::uuid[])', [reclaimScheduleIds])
        if (beforeRetention) {
          await client.query('update scheduled_jobs set is_enabled = $2 where id = $1', [
            retentionScheduleId,
            beforeRetention.is_enabled,
          ])
        } else {
          await client.query('delete from scheduled_jobs where id = $1', [retentionScheduleId])
        }
      })
    }
  })
})
