/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import { CommunicationChannel } from '../../../communication_channels/data/entities'
import { UserDevice } from '../../../devices/data/entities'
import { PushNotificationDelivery, type PushDeliveryStatus } from '../../data/entities'
import { MAX_ATTEMPTS, processPushDeliveryJob } from '../../lib/push-delivery'
import { reclaimStuckPushDeliveries } from '../../lib/push-reaper'
import { getPushStubAdapter, PUSH_STUB_PROVIDER_KEY } from '../../lib/push-stub-adapter'
import {
  PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR,
  PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
} from '../../lib/retention'
import {
  Migration20261214232000_push_notifications_retention_indexes,
  PUSH_NOTIFICATIONS_RETENTION_INDEXES,
} from '../../migrations/Migration20261214232000_push_notifications_retention_indexes'
import { setup as pushNotificationsSetup } from '../../setup'
import pushRetentionHandle, { handlePushNotificationsRetentionPruneJob } from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000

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
    id: `pg-push-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describeWithPostgres('TC-PUSH-NOTIFICATIONS-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    retentionDays: process.env[PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR],
    encryption: process.env.TENANT_DATA_ENCRYPTION,
  }

  function em(): EntityManager {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM not initialized')
    return orm.em
  }

  function fork(): EntityManager {
    return em().fork()
  }

  function makeContext() {
    return {
      jobId: `pg-push-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function seedTenant(label: string) {
    const f = fork()
    const now = new Date()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const deviceId = randomUUID()
    const channelId = randomUUID()
    const syntheticToken = `synthetic-pg-push-tok-${label}-${randomUUID().slice(0, 8)}`

    await f.execute(
      `insert into user_devices
         (id, tenant_id, organization_id, user_id, device_id, platform, push_token, push_provider, push_token_updated_at, last_seen_at, created_at, updated_at)
       values (?, ?, ?, ?, ?, 'ios', ?, ?, ?, ?, ?, ?)`,
      [
        deviceId,
        tenantId,
        organizationId,
        userId,
        `syn-pg-device-${label}-${deviceId.slice(0, 8)}`,
        syntheticToken,
        PUSH_STUB_PROVIDER_KEY,
        now,
        now,
        now,
        now,
      ],
    )

    await f.execute(
      `insert into communication_channels
         (id, provider_key, channel_type, display_name, is_active, is_primary, visibility, status, tenant_id, organization_id, created_at, updated_at)
       values (?, ?, 'push', ?, true, false, 'shared', 'connected', ?, ?, ?, ?)`,
      [channelId, PUSH_STUB_PROVIDER_KEY, `Synthetic PG Push ${label}`, tenantId, organizationId, now, now],
    )

    return { tenantId, organizationId, userId, deviceId, channelId, syntheticToken }
  }

  async function insertDelivery(input: {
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
  }): Promise<string> {
    const id = randomUUID()
    const createdAt = input.createdAt ?? input.updatedAt
    await fork().execute(
      `insert into push_notification_deliveries
         (id, tenant_id, organization_id, notification_id, notification_type_id, user_device_id, user_id,
          provider, token_snapshot, silent, status, attempts, last_error, payload, provider_response,
          created_at, sent_at, next_retry_at, updated_at)
       values (?, ?, ?, null, 'orders.shipped', ?, ?, ?, ?, false, ?, ?, ?, ?::jsonb, null, ?, ?, ?, ?)`,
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
        JSON.stringify({ title: 'Synthetic PG Push', body: 'Retention fixture', data: { fixture: true } }),
        createdAt,
        input.sentAt ?? null,
        input.nextRetryAt ?? null,
        input.updatedAt,
      ],
    )
    return id
  }

  async function readRows(): Promise<
    Array<{ id: string; tenant_id: string; status: string; attempts: number; next_retry_at: Date | null }>
  > {
    return fork().execute(
      'select id, tenant_id, status, attempts, next_retry_at from push_notification_deliveries order by id asc',
    )
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'push_ret_pg_test',
        POSTGRES_USER: 'push_ret_pg_test',
        POSTGRES_PASSWORD: 'push_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'push_ret_pg_test',
      user: 'push_ret_pg_test',
      password: 'push_ret_pg_test',
      entities: [PushNotificationDelivery, UserDevice, CommunicationChannel],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR]
    const f = fork()
    await f.execute('delete from push_notification_deliveries')
    await f.execute('delete from user_devices')
    await f.execute('delete from communication_channels')
  })

  afterAll(async () => {
    if (savedEnv.retentionDays === undefined) {
      delete process.env[PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR]
    } else {
      process.env[PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR] = savedEnv.retentionDays
    }
    if (savedEnv.encryption === undefined) {
      delete process.env.TENANT_DATA_ENCRYPTION
    } else {
      process.env.TENANT_DATA_ENCRYPTION = savedEnv.encryption
    }

    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('prunes all old terminal statuses across two tenants, preserves young/pending/retryable/sending rows, keeps live delivery & reclaim working, and stays idempotent', async () => {
    const tenantA = await seedTenant('a')
    const tenantB = await seedTenant('b')
    const now = Date.now()
    const pastWindow = new Date(now - 30 * DAY_MS - HOUR_MS)
    const olderStill = new Date(now - 45 * DAY_MS)
    const insideWindow = new Date(now - 30 * DAY_MS + HOUR_MS)
    const futureRetry = new Date(now + 10 * 60_000)

    const seedPerTenant = async (t: typeof tenantA) => {
      await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'sent',
        attempts: 1,
        sentAt: pastWindow,
        updatedAt: pastWindow,
      })
      await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'failed',
        attempts: 1,
        lastError: 'device_unregistered',
        updatedAt: pastWindow,
      })
      await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'skipped',
        attempts: 1,
        lastError: 'device_unavailable',
        updatedAt: pastWindow,
      })
      await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'expired',
        attempts: MAX_ATTEMPTS,
        lastError: 'send_timeout',
        updatedAt: pastWindow,
      })

      // Young terminal rows (includes old created_at/sent_at with young updated_at).
      const youngSentOldCreated = await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'sent',
        attempts: 1,
        createdAt: olderStill,
        sentAt: olderStill,
        updatedAt: insideWindow,
      })
      const youngFailed = await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'failed',
        attempts: 1,
        lastError: 'no_adapter',
        updatedAt: insideWindow,
      })
      const youngSkipped = await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'skipped',
        attempts: 1,
        lastError: 'device_unavailable',
        updatedAt: insideWindow,
      })
      const youngExpired = await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'expired',
        attempts: MAX_ATTEMPTS,
        lastError: 'send_timeout',
        updatedAt: insideWindow,
      })

      // In-flight and retryable rows past 30-day window -> MUST stay.
      const pendingFresh = await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'pending',
        attempts: 0,
        updatedAt: olderStill,
      })
      const pendingRetryable = await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'pending',
        attempts: 1,
        lastError: 'provider_transient_503',
        nextRetryAt: futureRetry,
        updatedAt: olderStill,
      })
      const sendingInFlight = await insertDelivery({
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        userId: t.userId,
        userDeviceId: t.deviceId,
        tokenSnapshot: t.syntheticToken,
        status: 'sending',
        attempts: MAX_ATTEMPTS,
        updatedAt: olderStill,
      })

      return {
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

    const a = await seedPerTenant(tenantA)
    const b = await seedPerTenant(tenantB)
    const ctx = makeContext()

    // Wrong-module payload isolation.
    await pushRetentionHandle(makeJob({ module: 'webhooks' }), ctx)
    await pushRetentionHandle(makeJob({ module: 'auth' }), ctx)
    expect(await readRows()).toHaveLength(22)

    // Execute push_notifications retention handler.
    await pushRetentionHandle(makeJob({ module: 'push_notifications' }), ctx)

    const expectedKept = [...a.keptIds, ...b.keptIds].sort()
    expect((await readRows()).map((r) => r.id)).toEqual(expectedKept)

    // Live in-flight lifecycle verification:
    // 1. Surviving retryable pending deliveries complete cleanly through processPushDeliveryJob.
    const stubAdapter = getPushStubAdapter()
    const resolveForSend = <T = unknown>(name: string): T => {
      if (name === 'UserDevice') return UserDevice as unknown as T
      if (name === 'CommunicationChannel') return CommunicationChannel as unknown as T
      if (name === 'channelAdapterRegistry') {
        return { get: (key: string) => (key === PUSH_STUB_PROVIDER_KEY ? stubAdapter : undefined) } as unknown as T
      }
      if (name === 'integrationCredentialsService') return undefined as unknown as T
      throw new Error(`[internal] unexpected resolve(${name})`)
    }

    const sentA = await processPushDeliveryJob(
      fork(),
      { deliveryId: a.pendingRetryable, tenantId: tenantA.tenantId, organizationId: tenantA.organizationId },
      resolveForSend,
    )
    const sentB = await processPushDeliveryJob(
      fork(),
      { deliveryId: b.pendingRetryable, tenantId: tenantB.tenantId, organizationId: tenantB.organizationId },
      resolveForSend,
    )
    expect(sentA).toEqual({ status: 'sent', deliveryId: a.pendingRetryable })
    expect(sentB).toEqual({ status: 'sent', deliveryId: b.pendingRetryable })

    // 2. Surviving stranded sending row (at MAX_ATTEMPTS) transitions cleanly via reclaimStuckPushDeliveries.
    const reclaimA = await reclaimStuckPushDeliveries(fork(), { tenantId: tenantA.tenantId })
    expect(reclaimA.expired).toBe(1)

    const rowsAfterLifecycle = new Map((await readRows()).map((r) => [r.id, r]))
    expect(rowsAfterLifecycle.get(a.pendingRetryable)).toMatchObject({
      status: 'sent',
      attempts: 2,
      next_retry_at: null,
    })
    expect(rowsAfterLifecycle.get(b.pendingRetryable)).toMatchObject({
      status: 'sent',
      attempts: 2,
      next_retry_at: null,
    })
    expect(rowsAfterLifecycle.get(a.sendingInFlight)?.status).toBe('expired')
    expect(rowsAfterLifecycle.get(b.sendingInFlight)?.status).toBe('sending')

    // Second retention run (with scheduler envelope fields) changes nothing (idempotent).
    const rerun = await handlePushNotificationsRetentionPruneJob(
      makeJob({
        module: 'push_notifications',
        tenantId: null,
        organizationId: null,
        _idempotencyKey: 'rerun-push-ret',
      }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(rerun?.totalAffected).toBe(0)
    expect((await readRows()).map((r) => r.id)).toEqual(expectedKept)
  })

  it('honors 0 opt-off and custom positive env window across both tenants', async () => {
    const tenantA = await seedTenant('ctl-a')
    const tenantB = await seedTenant('ctl-b')
    const now = Date.now()
    const tenDaysAgo = new Date(now - 10 * DAY_MS)
    const fiveDaysAgo = new Date(now - 5 * DAY_MS)

    const oldA = await insertDelivery({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      userId: tenantA.userId,
      userDeviceId: tenantA.deviceId,
      tokenSnapshot: tenantA.syntheticToken,
      status: 'sent',
      updatedAt: tenDaysAgo,
    })
    const oldB = await insertDelivery({
      tenantId: tenantB.tenantId,
      organizationId: tenantB.organizationId,
      userId: tenantB.userId,
      userDeviceId: tenantB.deviceId,
      tokenSnapshot: tenantB.syntheticToken,
      status: 'failed',
      updatedAt: tenDaysAgo,
    })
    const youngA = await insertDelivery({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      userId: tenantA.userId,
      userDeviceId: tenantA.deviceId,
      tokenSnapshot: tenantA.syntheticToken,
      status: 'skipped',
      updatedAt: fiveDaysAgo,
    })
    const youngB = await insertDelivery({
      tenantId: tenantB.tenantId,
      organizationId: tenantB.organizationId,
      userId: tenantB.userId,
      userDeviceId: tenantB.deviceId,
      tokenSnapshot: tenantB.syntheticToken,
      status: 'expired',
      updatedAt: fiveDaysAgo,
    })

    const ctx = makeContext()

    // 0 opt-off keeps everything.
    process.env[PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR] = '0'
    const disabledRes = await handlePushNotificationsRetentionPruneJob(
      makeJob({ module: 'push_notifications' }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(disabledRes?.results[0]?.disabled).toBe(true)
    expect(disabledRes?.totalAffected).toBe(0)
    expect((await readRows()).map((r) => r.id)).toEqual([oldA, oldB, youngA, youngB].sort())

    // Custom 7-day window prunes 10-day-old rows across both tenants and keeps 5-day-old rows.
    process.env[PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR] = '7'
    const customRes = await handlePushNotificationsRetentionPruneJob(
      makeJob({ module: 'push_notifications' }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(customRes?.totalAffected).toBe(2)
    expect((await readRows()).map((r) => r.id)).toEqual([youngA, youngB].sort())
  })

  it('drains bounded batches via coalesced continuations while preserving live in-flight rows', async () => {
    const tenantA = await seedTenant('batch-a')
    const tenantB = await seedTenant('batch-b')
    const oldAt = new Date(Date.now() - 40 * DAY_MS)
    const terminalStatuses: PushDeliveryStatus[] = ['sent', 'failed', 'skipped', 'expired']

    for (let i = 0; i < 3; i += 1) {
      await insertDelivery({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        userId: tenantA.userId,
        userDeviceId: tenantA.deviceId,
        tokenSnapshot: tenantA.syntheticToken,
        status: terminalStatuses[i % terminalStatuses.length],
        updatedAt: oldAt,
      })
    }
    for (let i = 0; i < 2; i += 1) {
      await insertDelivery({
        tenantId: tenantB.tenantId,
        organizationId: tenantB.organizationId,
        userId: tenantB.userId,
        userDeviceId: tenantB.deviceId,
        tokenSnapshot: tenantB.syntheticToken,
        status: terminalStatuses[(i + 1) % terminalStatuses.length],
        updatedAt: oldAt,
      })
    }

    const livePending = await insertDelivery({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      userId: tenantA.userId,
      userDeviceId: tenantA.deviceId,
      tokenSnapshot: tenantA.syntheticToken,
      status: 'pending',
      updatedAt: oldAt,
    })
    const liveSending = await insertDelivery({
      tenantId: tenantB.tenantId,
      organizationId: tenantB.organizationId,
      userId: tenantB.userId,
      userDeviceId: tenantB.deviceId,
      tokenSnapshot: tenantB.syntheticToken,
      status: 'sending',
      updatedAt: oldAt,
    })

    const ctx = makeContext()
    const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const queue = {
      enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
        queued.push({ payload, options })
      },
    }

    const first = await handlePushNotificationsRetentionPruneJob(
      makeJob({ module: 'push_notifications' }),
      ctx,
      { batchSize: 2, maxBatches: 1, continuationQueue: queue, logReport: false },
    )
    expect(first?.hasMore).toBe(true)
    expect(first?.continuationQueued).toBe(true)
    expect(queued).toEqual([
      {
        payload: { module: 'push_notifications' },
        options: { coalesce: { key: 'retention-prune:push_notifications' } },
      },
    ])

    for (let round = 0; round < 10 && queued.length > 0; round += 1) {
      const next = queued.shift()!
      await handlePushNotificationsRetentionPruneJob(
        makeJob(next.payload),
        ctx,
        { batchSize: 2, maxBatches: 1, continuationQueue: queue, logReport: false },
      )
    }

    expect(queued).toHaveLength(0)
    expect((await readRows()).map((r) => r.id)).toEqual([livePending, liveSending].sort())
  })

  it('applies, validates, uses, and rolls back the concurrent non-transactional retention index migration cleanly', async () => {
    const migration = Object.create(
      Migration20261214232000_push_notifications_retention_indexes.prototype,
    ) as Migration20261214232000_push_notifications_retention_indexes
    expect(migration.isTransactional()).toBe(false)

    const upSql = collectMigrationSql(Migration20261214232000_push_notifications_retention_indexes, 'up')
    const downSql = collectMigrationSql(Migration20261214232000_push_notifications_retention_indexes, 'down')
    const indexName = PUSH_NOTIFICATIONS_RETENTION_INDEXES[0].name

    // Re-running up() on top of orm.schema.create() proves drop-first retry safety.
    for (const sql of upSql) {
      await fork().execute(sql)
    }

    const validRows = await fork().execute<Array<{ indexname: string; indisvalid: boolean }>>(
      `select i.indexname, idx.indisvalid
         from pg_indexes i
         join pg_class c on c.relname = i.indexname
         join pg_index idx on idx.indexrelid = c.oid
        where i.schemaname = 'public'
          and i.indexname = ?`,
      [indexName],
    )
    expect(validRows).toEqual([{ indexname: indexName, indisvalid: true }])

    // Verify PostgreSQL planner can match the partial index for our retention predicate.
    const planText = await fork().transactional(async (txEm) => {
      await txEm.execute('set local enable_seqscan = off')
      const planRows = await txEm.execute<Array<{ 'QUERY PLAN': string }>>(
        `explain
         select id from push_notification_deliveries
          where status in ('sent', 'failed', 'skipped', 'expired')
            and updated_at < ?
          limit 500`,
        [new Date()],
      )
      return planRows.map((row) => row['QUERY PLAN']).join('\n')
    })
    expect(planText).toContain(indexName)

    // Roll back with down(), verify index is gone, then restore with up().
    for (const sql of downSql) {
      await fork().execute(sql)
    }
    const afterDown = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes where schemaname = 'public' and indexname = ?`,
      [indexName],
    )
    expect(afterDown).toEqual([])

    for (const sql of upSql) {
      await fork().execute(sql)
    }
    const afterRestore = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes where schemaname = 'public' and indexname = ?`,
      [indexName],
    )
    expect(afterRestore).toEqual([{ indexname: indexName }])
  })

  it('registers system retention schedule idempotently from setup.seedDefaults without enabling disabled schedules', async () => {
    const schedules = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name !== 'schedulerService') throw new Error(`unexpected resolve(${name})`)
        return {
          register: async (reg: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
            const existing = schedules.get(reg.id)
            const isEnabled = reg.isEnabled !== undefined ? reg.isEnabled : (existing?.isEnabled ?? true)
            schedules.set(reg.id, { ...reg, isEnabled })
          },
        }
      },
    }

    await pushNotificationsSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    const retentionId = stableScheduleUuid(PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY)
    expect(schedules.get(retentionId)?.isEnabled).toBe(true)

    schedules.get(retentionId)!.isEnabled = false

    await pushNotificationsSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    expect(schedules.get(retentionId)?.isEnabled).toBe(false)
  })
})
