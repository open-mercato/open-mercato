/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import type { Migration } from '@mikro-orm/migrations'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { WebhookHandlerContext } from '@open-mercato/shared/lib/webhooks'
import { WebhookIngestionEntity } from '../../data/entities'
import { Migration20260617141327_webhooks } from '../../migrations/Migration20260617141327_webhooks'
import { Migration20261222140000_webhooks_ingestion_claim } from '../../migrations/Migration20261222140000_webhooks_ingestion_claim'
import { clearWebhookHandlers, registerWebhookHandler } from '../inbound-registry'

const emitWebhooksEvent = jest.fn(async () => undefined)
const enqueueInboundDispatch = jest.fn(async () => 'recheck-job-1')

jest.mock('../../events', () => ({
  emitWebhooksEvent: (...args: unknown[]) => emitWebhooksEvent(...args),
}))

jest.mock('../queue', () => ({
  enqueueInboundDispatch: (...args: unknown[]) => enqueueInboundDispatch(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    em: EntityManager,
    entityName: unknown,
    where: unknown,
    options?: unknown,
  ) => em.findOne(entityName as never, where as never, options as never),
}))

import {
  buildInboundRecheckJobId,
  processInboundDispatchJob,
  reclaimStaleInboundIngestions,
  type InboundDispatchJob,
  type ProcessInboundDispatchOptions,
} from '../inbound-dispatch'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'webhooks_inbound_dispatch_test'
const DATABASE_USER = 'webhooks_inbound_dispatch'
const DATABASE_PASSWORD = 'webhooks_inbound_dispatch'
const CONCURRENT_WORKERS = 8

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Seeded = {
  ingestionId: string
  sourceKey: string
  eventType: string
  tenantId: string
  organizationId: string
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

function createBarrier(parties: number): () => Promise<void> {
  let arrived = 0
  let open: () => void = () => undefined
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return async () => {
    arrived += 1
    if (arrived >= parties) open()
    await opened
  }
}

const ctx: WebhookHandlerContext = {
  resolve: <T,>() => undefined as T,
}

describeWithPostgres('processInboundDispatchJob CAS & lease on real Postgres', () => {
  let postgres: StartedTestContainer | null = null
  let orm: TestOrm | null = null

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: DATABASE_NAME,
        POSTGRES_USER: DATABASE_USER,
        POSTGRES_PASSWORD: DATABASE_PASSWORD,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      entities: [WebhookIngestionEntity],
      debug: false,
      pool: { min: 0, max: CONCURRENT_WORKERS + 4 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await Promise.allSettled([orm?.close(true)])
    await Promise.allSettled([postgres?.stop()])
  })

  beforeEach(async () => {
    clearWebhookHandlers()
    jest.clearAllMocks()
    await requireOrm().em.fork().nativeDelete(WebhookIngestionEntity, {})
  })

  function requireOrm(): TestOrm {
    if (!orm) throw new Error('[internal] ORM not started')
    return orm
  }

  async function seedIngestion(overrides: Partial<WebhookIngestionEntity> = {}): Promise<Seeded> {
    const em = requireOrm().em.fork()
    const tenantId = overrides.tenantId ?? randomUUID()
    const organizationId = overrides.organizationId ?? randomUUID()
    const sourceKey = overrides.sourceKey ?? 'stripe'
    const eventType = overrides.eventType ?? 'payment_intent.succeeded'
    const now = new Date()
    const created = em.create(WebhookIngestionEntity, {
      sourceKey,
      eventType,
      externalMessageId: `evt_${randomUUID()}`,
      payload: { id: 'evt_1', amount: 4200 },
      headers: { 'stripe-signature': 't=1,v1=abc' },
      status: 'received',
      handlerCount: 0,
      tenantId,
      organizationId,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    })
    await em.flush()
    return {
      ingestionId: created.id,
      sourceKey,
      eventType,
      tenantId,
      organizationId,
    }
  }

  async function readIngestion(id: string): Promise<WebhookIngestionEntity> {
    const row = await requireOrm().em.fork().findOne(WebhookIngestionEntity, { id })
    if (!row) throw new Error('[internal] ingestion row missing')
    return row
  }

  function toJob(seeded: Seeded): InboundDispatchJob {
    return {
      ingestionId: seeded.ingestionId,
      sourceKey: seeded.sourceKey,
      eventType: seeded.eventType,
      tenantId: seeded.tenantId,
      organizationId: seeded.organizationId,
    }
  }

  function runDispatch(job: InboundDispatchJob, options: ProcessInboundDispatchOptions = {}) {
    return processInboundDispatchJob(requireOrm().em.fork(), job, ctx, options)
  }

  it('yields strictly one winner and zero double dispatch across concurrent workers claiming a pending ingestion', async () => {
    const seeded = await seedIngestion()
    const barrier = createBarrier(CONCURRENT_WORKERS)
    let executions = 0
    let active = 0
    let peakActive = 0

    registerWebhookHandler({
      meta: { source: seeded.sourceKey, event: seeded.eventType, id: 'payments:handle' },
      handler: async () => ({
        default: async () => {
          active += 1
          peakActive = Math.max(peakActive, active)
          executions += 1
          await new Promise((resolve) => setTimeout(resolve, 150))
          active -= 1
        },
      }),
    })

    await Promise.all(
      Array.from({ length: CONCURRENT_WORKERS }, async () => {
        await barrier()
        await runDispatch(toJob(seeded))
      }),
    )

    expect(executions).toBe(1)
    expect(peakActive).toBe(1)

    const row = await readIngestion(seeded.ingestionId)
    expect(row.status).toBe('processed')
    expect(row.handlerCount).toBe(1)
    expect(row.processingClaimToken).toBeNull()
    expect(row.processingClaimExpiresAt).toBeNull()
    expect(row.processedAt).toBeInstanceOf(Date)

    // Any loser that observed the active lease deduplicates onto a single deterministic recheck jobId
    const recheckJobIds = new Set(
      enqueueInboundDispatch.mock.calls.map((call) => (call[1] as { jobId?: string } | undefined)?.jobId),
    )
    expect(recheckJobIds.size).toBeLessThanOrEqual(1)
    expect(emitWebhooksEvent).toHaveBeenCalledTimes(1)
    expect(emitWebhooksEvent).toHaveBeenCalledWith(
      'webhooks.inbound.processed',
      expect.objectContaining({ ingestionId: seeded.ingestionId, handlerCount: 1, failedCount: 0 }),
    )
  }, 30_000)

  it('safely reclaims a crashed/stalled processing ingestion past its lease with strictly one winner', async () => {
    const expiredAt = new Date(Date.now() - 60_000)
    const seeded = await seedIngestion({
      status: 'processing',
      processingClaimToken: randomUUID(),
      processingClaimExpiresAt: expiredAt,
      updatedAt: expiredAt,
    })
    const legacyStaleAt = new Date(Date.now() - 600_000)
    const legacySeeded = await seedIngestion({
      status: 'processing',
      processingClaimToken: null,
      processingClaimExpiresAt: null,
      updatedAt: legacyStaleAt,
    })

    const executions: string[] = []
    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:reclaim' },
      handler: async () => ({
        default: async (payload) => {
          executions.push(payload.ingestionId)
          await new Promise((resolve) => setTimeout(resolve, 80))
        },
      }),
    })

    const barrier = createBarrier(CONCURRENT_WORKERS)
    await Promise.all(
      Array.from({ length: CONCURRENT_WORKERS }, async () => {
        await barrier()
        await runDispatch(toJob(seeded), { scheduleRecheck: false })
      }),
    )

    await runDispatch(toJob(legacySeeded), { scheduleRecheck: false })

    expect(executions.filter((id) => id === seeded.ingestionId)).toHaveLength(1)
    expect(executions.filter((id) => id === legacySeeded.ingestionId)).toHaveLength(1)

    const row = await readIngestion(seeded.ingestionId)
    expect(row.status).toBe('processed')
    expect(row.processingClaimToken).toBeNull()
    expect(row.processingClaimExpiresAt).toBeNull()

    const legacyRow = await readIngestion(legacySeeded.ingestionId)
    expect(legacyRow.status).toBe('processed')
    expect(legacyRow.processingClaimToken).toBeNull()
    expect(legacyRow.processingClaimExpiresAt).toBeNull()
  }, 30_000)

  it('does not double-dispatch an active unexpired processing lease and schedules a recheck', async () => {
    const activeToken = randomUUID()
    const expiresAt = new Date(Date.now() + 60_000)
    const seeded = await seedIngestion({
      status: 'processing',
      processingClaimToken: activeToken,
      processingClaimExpiresAt: expiresAt,
    })
    const legacyFresh = await seedIngestion({
      status: 'processing',
      processingClaimToken: null,
      processingClaimExpiresAt: null,
      updatedAt: new Date(),
    })

    let executions = 0
    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:active' },
      handler: async () => ({
        default: async () => {
          executions += 1
        },
      }),
    })

    await runDispatch(toJob(seeded))
    await runDispatch(toJob(legacyFresh), { scheduleRecheck: false })

    expect(executions).toBe(0)
    const row = await readIngestion(seeded.ingestionId)
    expect(row.status).toBe('processing')
    expect(row.processingClaimToken).toBe(activeToken)
    expect(row.processingClaimExpiresAt?.getTime()).toBe(expiresAt.getTime())

    expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
    expect(enqueueInboundDispatch).toHaveBeenCalledWith(
      toJob(seeded),
      expect.objectContaining({
        startLocalWorker: false,
        jobId: buildInboundRecheckJobId(seeded.ingestionId, expiresAt.getTime()),
        delayMs: expect.any(Number),
      }),
    )

    const legacyRow = await readIngestion(legacyFresh.ingestionId)
    expect(legacyRow.status).toBe('processing')
    expect(legacyRow.processingClaimToken).toBeNull()
  }, 30_000)

  it('fences a stalled zombie worker so it cannot overwrite a reclaiming successor or emit duplicate processed events', async () => {
    const seeded = await seedIngestion()
    const firstEntered = deferred()
    const releaseFirst = deferred()
    let callNumber = 0
    const handlerCalls: string[] = []

    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:step1' },
      handler: async () => ({
        default: async () => {
          callNumber += 1
          const currentCall = callNumber
          handlerCalls.push(`step1#${currentCall}`)
          if (currentCall === 1) {
            firstEntered.resolve()
            await releaseFirst.promise
          }
        },
      }),
    })
    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:step2' },
      handler: async () => ({
        default: async () => {
          handlerCalls.push('step2')
        },
      }),
    })

    // Worker A claims with a short lease and stalls inside step1
    const workerA = runDispatch(toJob(seeded), { leaseMs: 120, scheduleRecheck: false })
    await firstEntered.promise

    // Force lease expiry past Worker A's claim
    await requireOrm().em.fork().nativeUpdate(
      WebhookIngestionEntity,
      { id: seeded.ingestionId },
      { processingClaimExpiresAt: new Date(Date.now() - 1_000) },
    )

    // Worker B reclaims and completes both handlers
    await runDispatch(toJob(seeded), { leaseMs: 60_000, scheduleRecheck: false })

    const afterWorkerB = await readIngestion(seeded.ingestionId)
    expect(afterWorkerB.status).toBe('processed')
    expect(afterWorkerB.handlerCount).toBe(2)

    // Now Worker A wakes up; its fenced checkpoint must fail (0 rows) so step2 never runs twice
    releaseFirst.resolve()
    await workerA

    expect(handlerCalls).toEqual(['step1#1', 'step1#2', 'step2'])
    const finalRow = await readIngestion(seeded.ingestionId)
    expect(finalRow.status).toBe('processed')
    expect(finalRow.processingClaimToken).toBeNull()
    expect(emitWebhooksEvent).toHaveBeenCalledTimes(1)
  }, 30_000)

  it('never re-dispatches already processed or duplicate ingestions', async () => {
    const processedAt = new Date()
    const processed = await seedIngestion({ status: 'processed', processedAt, handlerCount: 1 })
    const duplicate = await seedIngestion({ status: 'duplicate', handlerCount: 0 })

    let executions = 0
    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:terminal' },
      handler: async () => ({
        default: async () => {
          executions += 1
        },
      }),
    })

    await runDispatch(toJob(processed))
    await runDispatch(toJob(duplicate))

    expect(executions).toBe(0)
    expect(enqueueInboundDispatch).not.toHaveBeenCalled()
    expect(emitWebhooksEvent).not.toHaveBeenCalled()
    expect((await readIngestion(processed.ingestionId)).status).toBe('processed')
    expect((await readIngestion(duplicate.ingestionId)).status).toBe('duplicate')
  }, 30_000)

  it('enforces strict tenant and organization isolation on claim, dispatch, and reclaim', async () => {
    const seeded = await seedIngestion({
      status: 'processing',
      processingClaimToken: randomUUID(),
      processingClaimExpiresAt: new Date(Date.now() - 60_000),
    })
    const wrongTenant = { ...toJob(seeded), tenantId: randomUUID() }
    const wrongOrg = { ...toJob(seeded), organizationId: randomUUID() }

    let executions = 0
    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:iso' },
      handler: async () => ({
        default: async () => {
          executions += 1
        },
      }),
    })

    await runDispatch(wrongTenant)
    await runDispatch(wrongOrg)

    const wrongTenantReclaim = await reclaimStaleInboundIngestions(requireOrm().em.fork(), {
      tenantId: wrongTenant.tenantId,
      organizationId: seeded.organizationId,
      sourceKey: seeded.sourceKey,
    })
    const wrongOrgReclaim = await reclaimStaleInboundIngestions(requireOrm().em.fork(), {
      tenantId: seeded.tenantId,
      organizationId: wrongOrg.organizationId,
      sourceKey: seeded.sourceKey,
    })

    expect(executions).toBe(0)
    expect(wrongTenantReclaim).toEqual({ scanned: 0, enqueued: 0, failed: 0 })
    expect(wrongOrgReclaim).toEqual({ scanned: 0, enqueued: 0, failed: 0 })
    expect(enqueueInboundDispatch).not.toHaveBeenCalled()
    expect((await readIngestion(seeded.ingestionId)).status).toBe('processing')

    // Legitimate owner scope reclaims and processes cleanly
    const ownerReclaim = await reclaimStaleInboundIngestions(requireOrm().em.fork(), {
      tenantId: seeded.tenantId,
      organizationId: seeded.organizationId,
      sourceKey: seeded.sourceKey,
    })
    expect(ownerReclaim).toEqual({ scanned: 1, enqueued: 1, failed: 0 })

    await runDispatch(toJob(seeded))
    expect(executions).toBe(1)
    expect((await readIngestion(seeded.ingestionId)).status).toBe('processed')
  }, 30_000)

  it('skips already-checkpointed handlers when reclaiming after a mid-flight crash', async () => {
    const seeded = await seedIngestion()
    const calls: string[] = []
    let failOnStep2 = true

    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:first' },
      handler: async () => ({
        default: async () => {
          calls.push('first')
        },
      }),
    })
    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:second' },
      handler: async () => ({
        default: async () => {
          calls.push('second')
          if (failOnStep2) {
            failOnStep2 = false
            throw new Error('transient downstream outage')
          }
        },
      }),
    })

    await runDispatch(toJob(seeded), { scheduleRecheck: false })
    const failedRow = await readIngestion(seeded.ingestionId)
    expect(failedRow.status).toBe('failed')
    expect(failedRow.processingClaimToken).toBeNull()

    // Retry reclaims the failed ingestion and only runs payments:second
    await runDispatch(toJob(seeded), { scheduleRecheck: false })
    const processedRow = await readIngestion(seeded.ingestionId)
    expect(processedRow.status).toBe('processed')
    expect(calls).toEqual(['first', 'second', 'second'])
  }, 30_000)

  it('skips already-checkpointed handlers when reclaiming a stalled processing ingestion past its lease', async () => {
    const seeded = await seedIngestion()
    const calls: string[] = []
    const secondEntered = deferred()
    const releaseSecond = deferred()
    let secondCall = 0

    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:checkpoint-first' },
      handler: async () => ({
        default: async () => {
          calls.push('first')
        },
      }),
    })
    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:checkpoint-second' },
      handler: async () => ({
        default: async () => {
          secondCall += 1
          calls.push(`second#${secondCall}`)
          if (secondCall === 1) {
            secondEntered.resolve()
            await releaseSecond.promise
          }
        },
      }),
    })

    // Worker A runs first handler (checkpointed to DB), then stalls inside second handler
    const workerA = runDispatch(toJob(seeded), { leaseMs: 120, scheduleRecheck: false })
    await secondEntered.promise

    const midFlightRow = await readIngestion(seeded.ingestionId)
    expect(midFlightRow.status).toBe('processing')
    expect(midFlightRow.handlerResults).toEqual([
      expect.objectContaining({ handlerId: 'payments:checkpoint-first', status: 'success' }),
    ])

    // Expire Worker A's lease to simulate Worker A dying mid-flight during handler 2
    await requireOrm().em.fork().nativeUpdate(
      WebhookIngestionEntity,
      { id: seeded.ingestionId },
      { processingClaimExpiresAt: new Date(Date.now() - 1_000) },
    )

    // Worker B reclaims the expired processing row and skips the already-checkpointed first handler
    await runDispatch(toJob(seeded), { leaseMs: 60_000, scheduleRecheck: false })

    releaseSecond.resolve()
    await workerA

    expect(calls).toEqual(['first', 'second#1', 'second#2'])
    const finalRow = await readIngestion(seeded.ingestionId)
    expect(finalRow.status).toBe('processed')
    expect(finalRow.handlerCount).toBe(2)
    expect(finalRow.processingClaimToken).toBeNull()
    expect(emitWebhooksEvent).toHaveBeenCalledTimes(1)
  }, 30_000)

  it('releases a claimed ingestion immediately on unexpected processing errors so retries proceed without waiting', async () => {
    const seeded = await seedIngestion()
    let executions = 0
    registerWebhookHandler({
      meta: { source: 'stripe', event: '*', id: 'payments:err' },
      handler: async () => ({
        default: async () => {
          executions += 1
        },
      }),
    })

    const brokenEm = requireOrm().em.fork()
    jest.spyOn(brokenEm, 'findOne').mockRejectedValueOnce(new Error('transient read error'))

    await expect(
      processInboundDispatchJob(brokenEm, toJob(seeded), ctx, { scheduleRecheck: false }),
    ).rejects.toThrow('transient read error')

    const releasedRow = await readIngestion(seeded.ingestionId)
    expect(releasedRow.status).toBe('received')
    expect(releasedRow.processingClaimToken).toBeNull()
    expect(releasedRow.processingClaimExpiresAt).toBeNull()

    await runDispatch(toJob(seeded), { scheduleRecheck: false })
    expect(executions).toBe(1)
    expect((await readIngestion(seeded.ingestionId)).status).toBe('processed')
  }, 30_000)

  it('reclaimStaleInboundIngestions selects only expired processing rows in scope and leaves active/terminal/other-source rows untouched', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const stale = await seedIngestion({
      tenantId,
      organizationId,
      sourceKey: 'stripe',
      status: 'processing',
      processingClaimToken: randomUUID(),
      processingClaimExpiresAt: new Date(Date.now() - 10_000),
    })
    await seedIngestion({
      tenantId,
      organizationId,
      sourceKey: 'stripe',
      status: 'processing',
      processingClaimToken: randomUUID(),
      processingClaimExpiresAt: new Date(Date.now() + 60_000),
    })
    await seedIngestion({
      tenantId,
      organizationId,
      sourceKey: 'stripe',
      status: 'processed',
    })
    await seedIngestion({
      tenantId,
      organizationId,
      sourceKey: 'paypal',
      status: 'processing',
      processingClaimToken: randomUUID(),
      processingClaimExpiresAt: new Date(Date.now() - 10_000),
    })

    const result = await reclaimStaleInboundIngestions(requireOrm().em.fork(), {
      tenantId,
      organizationId,
      sourceKey: 'stripe',
    })

    expect(result).toEqual({ scanned: 1, enqueued: 1, failed: 0 })
    expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
    expect(enqueueInboundDispatch).toHaveBeenCalledWith(
      toJob(stale),
      expect.objectContaining({ startLocalWorker: false }),
    )
  }, 30_000)

  it('round-trips Migration20261222140000_webhooks_ingestion_claim up/down/up without losing historical rows', async () => {
    const migrationSchema = `webhook_ing_mig_${randomUUID().replaceAll('-', '')}`
    const em = requireOrm().em.fork()
    const table = `"${migrationSchema}"."webhook_ingestions"`
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const createdAt = new Date()

    async function runMigration(migration: Migration, direction: 'up' | 'down') {
      await migration[direction]()
      for (const query of migration.getQueries()) {
        if (typeof query !== 'string') throw new Error('[internal] Expected SQL string')
        await em.execute(query)
      }
    }

    async function readColumns() {
      return em.execute<Array<{ column_name: string; data_type: string; is_nullable: string }>>(
        `select column_name, data_type, is_nullable
           from information_schema.columns
          where table_schema = ? and table_name = 'webhook_ingestions'
          order by column_name asc`,
        [migrationSchema],
      )
    }

    await em.begin()
    try {
      await em.execute(`create schema "${migrationSchema}"`)
      await em.execute(`set local search_path to "${migrationSchema}"`)

      await runMigration(new Migration20260617141327_webhooks(em.getDriver(), requireOrm().config), 'up')
      const baseColumns = await readColumns()

      const historicalId = randomUUID()
      await em.execute(
        `insert into ${table}
          (id, source_key, event_type, external_message_id, payload, status, handler_count,
           organization_id, tenant_id, created_at, updated_at)
         values (?, 'stripe', 'payment_intent.succeeded', 'evt_hist', '{"ok":true}'::jsonb, 'processing', 0, ?, ?, ?, ?)`,
        [historicalId, organizationId, tenantId, createdAt, createdAt],
      )
      const historicalBefore = await em.execute(`select * from ${table} order by id`)

      // Up (twice to verify idempotency)
      await runMigration(new Migration20261222140000_webhooks_ingestion_claim(em.getDriver(), requireOrm().config), 'up')
      await runMigration(new Migration20261222140000_webhooks_ingestion_claim(em.getDriver(), requireOrm().config), 'up')

      const migratedColumns = await readColumns()
      expect(migratedColumns).toEqual(
        [
          ...baseColumns,
          { column_name: 'processing_claim_expires_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
          { column_name: 'processing_claim_token', data_type: 'uuid', is_nullable: 'YES' },
        ].sort((a, b) => a.column_name.localeCompare(b.column_name)),
      )

      const migratedRows = await em.execute<Array<{ id: string; processing_claim_token: string | null; processing_claim_expires_at: Date | null }>>(
        `select id, processing_claim_token, processing_claim_expires_at from ${table}`,
      )
      expect(migratedRows).toEqual([
        { id: historicalId, processing_claim_token: null, processing_claim_expires_at: null },
      ])

      // Down restores exact base schema and rows
      await runMigration(new Migration20261222140000_webhooks_ingestion_claim(em.getDriver(), requireOrm().config), 'down')
      expect(await readColumns()).toEqual(baseColumns)
      expect(await em.execute(`select * from ${table} order by id`)).toEqual(historicalBefore)

      // Re-up cleanly succeeds
      await runMigration(new Migration20261222140000_webhooks_ingestion_claim(em.getDriver(), requireOrm().config), 'up')
      expect(await readColumns()).toEqual(migratedColumns)
    } finally {
      await em.rollback()
    }
  }, 30_000)
})
