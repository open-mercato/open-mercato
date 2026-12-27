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
import {
  InboundEndpointConfigEntity,
  WebhookDeliveryEntity,
  WebhookEntity,
  WebhookInboundReceiptEntity,
  WebhookIngestionEntity,
} from '../../data/entities'
import {
  DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS,
  DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS,
  WEBHOOK_DELIVERIES_RETENTION_ENV_VAR,
  WEBHOOK_INGESTIONS_RETENTION_ENV_VAR,
  WEBHOOKS_MODULE_ID,
  WEBHOOKS_RETENTION_SCHEDULE_KEY,
} from '../../lib/retention'
import {
  Migration20261214231000_webhooks_retention_indexes,
  WEBHOOKS_RETENTION_INDEXES,
} from '../../migrations/Migration20261214231000_webhooks_retention_indexes'
import { receiveInboundWebhook } from '../../lib/inbound-receipt'
import { setup as webhooksSetup } from '../../setup'
import webhooksRetentionHandle, { handleWebhooksRetentionPruneJob } from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const DELIVERY_WINDOW_MS = DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS * DAY_MS
const INGESTION_WINDOW_MS = DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS * DAY_MS
const FIXTURE_ENDPOINT_BASE = 'https://webhooks-ret-fixture.invalid/hooks'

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
    id: `pg-webhooks-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describeWithPostgres('TC-WEBHOOKS-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    deliveries: process.env[WEBHOOK_DELIVERIES_RETENTION_ENV_VAR],
    ingestions: process.env[WEBHOOK_INGESTIONS_RETENTION_ENV_VAR],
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
      jobId: `pg-webhooks-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function seedWebhookTenant(label: string) {
    const f = fork()
    const now = new Date()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const webhookId = randomUUID()

    await f.execute(
      `insert into webhooks
        (id, name, url, secret, subscribed_events, http_method, is_active, delivery_strategy,
         max_retries, timeout_ms, rate_limit_per_minute, consecutive_failures, auto_disable_threshold,
         organization_id, tenant_id, created_at, updated_at)
       values (?, ?, ?, ?, '["fixture.event.created"]'::jsonb, 'POST', true, 'http',
         3, 5000, 0, 0, 100, ?, ?, ?, ?)`,
      [
        webhookId,
        `Fixture webhook ${label}`,
        `${FIXTURE_ENDPOINT_BASE}/${label}`,
        `fixture-placeholder-not-a-secret-${label}-${webhookId.slice(0, 8)}`,
        organizationId,
        tenantId,
        now,
        now,
      ],
    )

    return { tenantId, organizationId, webhookId }
  }

  async function insertDelivery(input: {
    webhookId: string
    tenantId: string
    organizationId: string
    status: 'pending' | 'sending' | 'delivered' | 'failed' | 'expired'
    updatedAt: Date
    createdAt?: Date
  }): Promise<string> {
    const id = randomUUID()
    const createdAt = input.createdAt ?? input.updatedAt
    await fork().execute(
      `insert into webhook_deliveries
        (id, webhook_id, event_type, message_id, payload, status, attempt_number, max_attempts,
         target_url, enqueued_at, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, 'fixture.event.created', ?, '{"fixture":true}'::jsonb, ?, 1, 3,
         ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.webhookId,
        `msg_${id}`,
        input.status,
        `${FIXTURE_ENDPOINT_BASE}/delivery`,
        createdAt,
        input.organizationId,
        input.tenantId,
        createdAt,
        input.updatedAt,
      ],
    )
    return id
  }

  async function insertIngestion(input: {
    tenantId: string
    organizationId: string
    status: 'received' | 'processing' | 'processed' | 'failed' | 'duplicate'
    updatedAt: Date
    createdAt?: Date
  }): Promise<string> {
    const id = randomUUID()
    const createdAt = input.createdAt ?? input.updatedAt
    await fork().execute(
      `insert into webhook_ingestions
        (id, source_key, event_type, external_message_id, payload, status, handler_count,
         organization_id, tenant_id, created_at, updated_at)
       values (?, 'fixture_source', 'fixture.inbound.event', ?, '{"fixture":true}'::jsonb, ?, 1,
         ?, ?, ?, ?)`,
      [
        id,
        `ext_${id}`,
        input.status,
        input.organizationId,
        input.tenantId,
        createdAt,
        input.updatedAt,
      ],
    )
    return id
  }

  async function insertInboundReceipt(input: {
    tenantId: string
    organizationId: string
    ingestionId?: string | null
    createdAt: Date
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into webhook_inbound_receipts
        (id, endpoint_id, message_id, provider_key, event_type, ingestion_id,
         dispatch_queued, received_event_published, organization_id, tenant_id, created_at)
       values (?, 'fixture_endpoint', ?, 'fixture_provider', 'fixture.inbound.event', ?,
         true, true, ?, ?, ?)`,
      [
        id,
        `rcpt_${id}`,
        input.ingestionId ?? null,
        input.organizationId,
        input.tenantId,
        input.createdAt,
      ],
    )
    return id
  }

  async function readIds(
    table: 'webhooks' | 'webhook_deliveries' | 'webhook_ingestions' | 'webhook_inbound_receipts',
  ): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(`select id from ${table} order by id asc`)
    return rows.map((row) => row.id)
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'webhooks_ret_pg_test',
        POSTGRES_USER: 'webhooks_ret_pg_test',
        POSTGRES_PASSWORD: 'webhooks_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'webhooks_ret_pg_test',
      user: 'webhooks_ret_pg_test',
      password: 'webhooks_ret_pg_test',
      entities: [
        WebhookEntity,
        WebhookDeliveryEntity,
        WebhookInboundReceiptEntity,
        WebhookIngestionEntity,
        InboundEndpointConfigEntity,
      ],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]
    delete process.env[WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]
    const f = fork()
    await f.execute('delete from webhook_deliveries')
    await f.execute('delete from webhook_ingestions')
    await f.execute('delete from webhook_inbound_receipts')
    await f.execute('delete from webhooks')
  })

  afterAll(async () => {
    if (savedEnv.deliveries === undefined) delete process.env[WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]
    else process.env[WEBHOOK_DELIVERIES_RETENTION_ENV_VAR] = savedEnv.deliveries
    if (savedEnv.ingestions === undefined) delete process.env[WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]
    else process.env[WEBHOOK_INGESTIONS_RETENTION_ENV_VAR] = savedEnv.ingestions

    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('prunes terminal payloads across tenants, preserving timestamp-less deduplication after 90 days', async () => {
    const tenantA = await seedWebhookTenant('a')
    const tenantB = await seedWebhookTenant('b')
    const now = Date.now()
    const pastDeliveryWindow = new Date(now - DELIVERY_WINDOW_MS - HOUR_MS)
    const insideDeliveryWindow = new Date(now - DELIVERY_WINDOW_MS + HOUR_MS)
    const pastIngestionWindow = new Date(now - INGESTION_WINDOW_MS - HOUR_MS)
    const insideIngestionWindow = new Date(now - INGESTION_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 90 * DAY_MS)

    const seedPerTenant = async (t: typeof tenantA) => {
      // Eligible terminal deliveries past 30d window
      await insertDelivery({ ...t, status: 'delivered', updatedAt: pastDeliveryWindow, createdAt: veryOld })
      await insertDelivery({ ...t, status: 'failed', updatedAt: pastDeliveryWindow, createdAt: veryOld })
      await insertDelivery({ ...t, status: 'expired', updatedAt: pastDeliveryWindow, createdAt: veryOld })

      // Kept deliveries: young terminal rows (even if createdAt is very old — age anchor is updated_at)
      // plus active pending/sending rows even when updated_at is far past the window.
      const youngDelivered = await insertDelivery({ ...t, status: 'delivered', updatedAt: insideDeliveryWindow, createdAt: veryOld })
      const youngFailed = await insertDelivery({ ...t, status: 'failed', updatedAt: insideDeliveryWindow, createdAt: veryOld })
      const youngExpired = await insertDelivery({ ...t, status: 'expired', updatedAt: insideDeliveryWindow, createdAt: veryOld })
      const oldPending = await insertDelivery({ ...t, status: 'pending', updatedAt: veryOld, createdAt: veryOld })
      const oldSending = await insertDelivery({ ...t, status: 'sending', updatedAt: veryOld, createdAt: veryOld })

      // Eligible terminal ingestions past 30d window
      const oldProcessed = await insertIngestion({ ...t, status: 'processed', updatedAt: pastIngestionWindow, createdAt: veryOld })
      await insertIngestion({ ...t, status: 'failed', updatedAt: pastIngestionWindow, createdAt: veryOld })
      await insertIngestion({ ...t, status: 'duplicate', updatedAt: pastIngestionWindow, createdAt: veryOld })

      // Kept ingestions: young terminal rows + in-flight received/processing even when very old.
      const youngProcessed = await insertIngestion({ ...t, status: 'processed', updatedAt: insideIngestionWindow, createdAt: veryOld })
      const youngFailedIng = await insertIngestion({ ...t, status: 'failed', updatedAt: insideIngestionWindow, createdAt: veryOld })
      const youngDuplicate = await insertIngestion({ ...t, status: 'duplicate', updatedAt: insideIngestionWindow, createdAt: veryOld })
      const oldReceived = await insertIngestion({ ...t, status: 'received', updatedAt: veryOld, createdAt: veryOld })
      const oldProcessing = await insertIngestion({ ...t, status: 'processing', updatedAt: veryOld, createdAt: veryOld })

      // The completed receipt must outlive the ingestion it refers to.
      const oldReceipt = await insertInboundReceipt({ ...t, ingestionId: oldProcessed, createdAt: veryOld })
      const recentReceipt = await insertInboundReceipt({ ...t, ingestionId: youngProcessed, createdAt: insideIngestionWindow })

      return {
        keptDeliveries: [youngDelivered, youngFailed, youngExpired, oldPending, oldSending],
        keptIngestions: [youngProcessed, youngFailedIng, youngDuplicate, oldReceived, oldProcessing],
        keptReceipts: [oldReceipt, recentReceipt],
      }
    }

    const a = await seedPerTenant(tenantA)
    const b = await seedPerTenant(tenantB)
    const ctx = makeContext()

    // Cross-module payload isolation: another module's job must touch nothing.
    await webhooksRetentionHandle(makeJob({ module: 'auth' }), ctx)
    expect(await readIds('webhook_deliveries')).toHaveLength(16)
    expect(await readIds('webhook_ingestions')).toHaveLength(16)
    expect(await readIds('webhook_inbound_receipts')).toHaveLength(4)

    // Run webhooks retention pruner.
    await webhooksRetentionHandle(makeJob({ module: WEBHOOKS_MODULE_ID }), ctx)

    const expectedDeliveries = [...a.keptDeliveries, ...b.keptDeliveries].sort()
    const expectedIngestions = [...a.keptIngestions, ...b.keptIngestions].sort()
    const expectedReceipts = [...a.keptReceipts, ...b.keptReceipts].sort()
    const expectedWebhooks = [tenantA.webhookId, tenantB.webhookId].sort()

    expect(await readIds('webhook_deliveries')).toEqual(expectedDeliveries)
    expect(await readIds('webhook_ingestions')).toEqual(expectedIngestions)
    expect(await readIds('webhook_inbound_receipts')).toEqual(expectedReceipts)
    expect(await readIds('webhooks')).toEqual(expectedWebhooks)

    // A timestamp-less redelivery after the original payload has been purged
    // must not create another ingestion or schedule either side effect again.
    await expect(receiveInboundWebhook(fork(), {
      tenantId: tenantA.tenantId, organizationId: tenantA.organizationId,
      endpointId: 'fixture_endpoint', messageId: `rcpt_${a.keptReceipts[0]}`,
      providerKey: 'fixture_provider', eventType: 'fixture.inbound.event',
      sourceKey: 'fixture_provider', headers: {}, payload: { fixture: true },
    })).resolves.toBe(true)
    expect(await readIds('webhook_ingestions')).toEqual(expectedIngestions)

    // Second run (with scheduler envelope fields) must be an exact no-op.
    const secondRun = await handleWebhooksRetentionPruneJob(
      makeJob({
        module: WEBHOOKS_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: `rerun-webhooks-${randomUUID()}`,
      }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(secondRun?.totalAffected).toBe(0)
    expect(secondRun?.errors).toEqual([])
    expect(await readIds('webhook_deliveries')).toEqual(expectedDeliveries)
    expect(await readIds('webhook_ingestions')).toEqual(expectedIngestions)
    expect(await readIds('webhook_inbound_receipts')).toEqual(expectedReceipts)
  })

  it('honors 0 opt-off independently per table and when both are disabled across both tenants', async () => {
    const tenantA = await seedWebhookTenant('opt-a')
    const tenantB = await seedWebhookTenant('opt-b')
    const veryOld = new Date(Date.now() - 90 * DAY_MS)

    const deliveryIds = [
      await insertDelivery({ ...tenantA, status: 'delivered', updatedAt: veryOld }),
      await insertDelivery({ ...tenantB, status: 'failed', updatedAt: veryOld }),
    ].sort()
    const ingestionIds = [
      await insertIngestion({ ...tenantA, status: 'processed', updatedAt: veryOld }),
      await insertIngestion({ ...tenantB, status: 'duplicate', updatedAt: veryOld }),
    ].sort()
    const receiptIds = [
      await insertInboundReceipt({ ...tenantA, createdAt: veryOld }),
      await insertInboundReceipt({ ...tenantB, createdAt: veryOld }),
    ].sort()

    const ctx = makeContext()

    // All delete rules disabled -> nothing pruned.
    process.env[WEBHOOK_DELIVERIES_RETENTION_ENV_VAR] = '0'
    process.env[WEBHOOK_INGESTIONS_RETENTION_ENV_VAR] = '0'
    const allOff = await handleWebhooksRetentionPruneJob(
      makeJob({ module: WEBHOOKS_MODULE_ID }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(allOff?.results.slice(0, 2).every((r) => r.disabled)).toBe(true)
    expect(allOff?.totalAffected).toBe(0)
    expect(await readIds('webhook_deliveries')).toEqual(deliveryIds)
    expect(await readIds('webhook_ingestions')).toEqual(ingestionIds)
    expect(await readIds('webhook_inbound_receipts')).toEqual(receiptIds)

    // Only deliveries disabled -> ingestions prune, deliveries & receipts remain.
    delete process.env[WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]
    const deliveriesOffOnly = await handleWebhooksRetentionPruneJob(
      makeJob({ module: WEBHOOKS_MODULE_ID }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(deliveriesOffOnly?.results[0]?.disabled).toBe(true)
    expect(deliveriesOffOnly?.results[1]?.disabled).toBe(false)
    expect(deliveriesOffOnly?.results[1]?.affected).toBe(2)
    expect(await readIds('webhook_deliveries')).toEqual(deliveryIds)
    expect(await readIds('webhook_ingestions')).toEqual([])
    expect(await readIds('webhook_inbound_receipts')).toEqual(receiptIds)
  })

  it('drains bounded batches across coalesced continuations for both webhook tables', async () => {
    const tenantA = await seedWebhookTenant('batch-a')
    const tenantB = await seedWebhookTenant('batch-b')
    const oldAt = new Date(Date.now() - 45 * DAY_MS)
    const freshAt = new Date(Date.now() - 2 * DAY_MS)

    for (let i = 0; i < 3; i += 1) {
      await insertDelivery({ ...tenantA, status: 'delivered', updatedAt: oldAt })
      await insertIngestion({ ...tenantA, status: 'processed', updatedAt: oldAt })
    }
    for (let i = 0; i < 2; i += 1) {
      await insertDelivery({ ...tenantB, status: 'expired', updatedAt: oldAt })
      await insertIngestion({ ...tenantB, status: 'failed', updatedAt: oldAt })
    }

    const keptDelivery = await insertDelivery({ ...tenantA, status: 'pending', updatedAt: oldAt })
    const keptFreshDelivery = await insertDelivery({ ...tenantB, status: 'delivered', updatedAt: freshAt })
    const keptIngestion = await insertIngestion({ ...tenantA, status: 'processing', updatedAt: oldAt })
    const keptFreshIngestion = await insertIngestion({ ...tenantB, status: 'processed', updatedAt: freshAt })
    const keptReceipt = await insertInboundReceipt({ ...tenantA, createdAt: oldAt })

    const ctx = makeContext()
    const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const continuationQueue = {
      enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
        queued.push({ payload, options })
      },
    }

    const first = await handleWebhooksRetentionPruneJob(
      makeJob({ module: WEBHOOKS_MODULE_ID }),
      ctx,
      { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
    )
    expect(first?.hasMore).toBe(true)
    expect(first?.continuationQueued).toBe(true)
    expect(first?.totalAffected).toBe(4)
    expect(queued).toEqual([
      {
        payload: { module: WEBHOOKS_MODULE_ID },
        options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${WEBHOOKS_MODULE_ID}` } },
      },
    ])

    let rounds = 1
    while (queued.length > 0 && rounds < 10) {
      const next = queued.shift()!
      rounds += 1
      await handleWebhooksRetentionPruneJob(
        makeJob(next.payload),
        ctx,
        { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
      )
    }

    expect(queued).toHaveLength(0)
    expect(await readIds('webhook_deliveries')).toEqual([keptDelivery, keptFreshDelivery].sort())
    expect(await readIds('webhook_ingestions')).toEqual([keptIngestion, keptFreshIngestion].sort())
    expect(await readIds('webhook_inbound_receipts')).toEqual([keptReceipt])
  })

  it('applies and rolls back concurrent non-transactional partial index migration cleanly', async () => {
    const migration = Object.create(
      Migration20261214231000_webhooks_retention_indexes.prototype,
    ) as Migration20261214231000_webhooks_retention_indexes
    expect(migration.isTransactional()).toBe(false)

    const upSql = collectMigrationSql(Migration20261214231000_webhooks_retention_indexes, 'up')
    const downSql = collectMigrationSql(Migration20261214231000_webhooks_retention_indexes, 'down')
    const expectedIndexes = WEBHOOKS_RETENTION_INDEXES.map((entry) => entry.name)

    // Re-running up() on top of orm.schema.create() proves drop-first retry safety.
    for (const sql of upSql) {
      await fork().execute(sql)
    }

    const presentAfterUp = await fork().execute<Array<{ indexname: string; indisvalid: boolean }>>(
      `select i.indexname, pg_idx.indisvalid
         from pg_indexes i
         join pg_class c on c.relname = i.indexname
         join pg_index pg_idx on pg_idx.indexrelid = c.oid
        where i.schemaname = 'public'
          and i.indexname in (${expectedIndexes.map(() => '?').join(', ')})
        order by i.indexname asc`,
      expectedIndexes,
    )
    expect(presentAfterUp.map((r) => r.indexname)).toEqual([...expectedIndexes].sort())
    expect(presentAfterUp.every((r) => r.indisvalid)).toBe(true)

    // Roll back with down(), verify both indexes are removed, then restore with up().
    for (const sql of downSql) {
      await fork().execute(sql)
    }
    const presentAfterDown = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${expectedIndexes.map(() => '?').join(', ')})`,
      expectedIndexes,
    )
    expect(presentAfterDown).toEqual([])

    for (const sql of upSql) {
      await fork().execute(sql)
    }
    const presentAfterRestore = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${expectedIndexes.map(() => '?').join(', ')})`,
      expectedIndexes,
    )
    expect(presentAfterRestore).toHaveLength(expectedIndexes.length)
  })

  it('registers the system schedule idempotently from webhooks setup without re-enabling disabled schedules', async () => {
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

    await webhooksSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    const scheduleId = stableScheduleUuid(WEBHOOKS_RETENTION_SCHEDULE_KEY)
    expect(schedules.get(scheduleId)).toMatchObject({
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: WEBHOOKS_MODULE_ID },
      sourceModule: WEBHOOKS_MODULE_ID,
      isEnabled: true,
    })

    schedules.get(scheduleId)!.isEnabled = false

    await webhooksSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
  })
})
