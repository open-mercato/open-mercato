import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS,
  DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS,
  WEBHOOK_DELIVERIES_RETENTION_ENV_VAR,
  WEBHOOK_INGESTIONS_RETENTION_ENV_VAR,
  WEBHOOKS_MODULE_ID,
  WEBHOOKS_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'

export const integrationMeta = {
  dependsOnModules: ['webhooks'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const DELIVERY_WINDOW_MS = DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS * DAY_MS
const INGESTION_WINDOW_MS = DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS * DAY_MS
const FIXTURE_ENDPOINT_BASE = 'https://webhooks-ret-fixture.invalid/hooks'

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [
    async ({}, use) => {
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
  webhookId: string
}

function getEm(container: Awaited<ReturnType<typeof createRequestContainer>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

async function createTenantFixture(em: EntityManager, label: string): Promise<TenantFixture> {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const webhookId = randomUUID()
  const now = new Date()

  await em.execute(
    `insert into webhooks
      (id, name, url, secret, subscribed_events, http_method, is_active, delivery_strategy,
       max_retries, timeout_ms, rate_limit_per_minute, consecutive_failures, auto_disable_threshold,
       organization_id, tenant_id, created_at, updated_at)
     values (?, ?, ?, ?, '["fixture.event.created"]'::jsonb, 'POST', true, 'http',
       3, 5000, 0, 0, 100, ?, ?, ?, ?)`,
    [
      webhookId,
      `tc-webhooks-ret-${label}-${webhookId.slice(0, 8)}`,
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

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  fixtures: TenantFixture[],
): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const placeholders = tenantIds.map(() => '?').join(', ')
  const em = getEm(container)
  await em.execute(`delete from webhook_deliveries where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from webhook_ingestions where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from webhook_inbound_receipts where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from webhooks where tenant_id in (${placeholders})`, tenantIds)
}

async function insertDelivery(
  em: EntityManager,
  input: {
    webhookId: string
    tenantId: string
    organizationId: string
    status: 'pending' | 'sending' | 'delivered' | 'failed' | 'expired'
    updatedAt: Date
    createdAt?: Date
  },
): Promise<string> {
  const id = randomUUID()
  const createdAt = input.createdAt ?? input.updatedAt
  await em.execute(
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

async function insertIngestion(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    status: 'received' | 'processing' | 'processed' | 'failed' | 'duplicate'
    updatedAt: Date
    createdAt?: Date
  },
): Promise<string> {
  const id = randomUUID()
  const createdAt = input.createdAt ?? input.updatedAt
  await em.execute(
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

async function insertInboundReceipt(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    ingestionId?: string | null
    dispatched?: boolean
    published?: boolean
    claimed?: boolean
    createdAt: Date
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into webhook_inbound_receipts
      (id, endpoint_id, message_id, provider_key, event_type, ingestion_id,
       dispatch_queued, received_event_published, delivery_claim_token, organization_id, tenant_id, created_at)
     values (?, 'fixture_endpoint', ?, 'fixture_provider', 'fixture.inbound.event', ?,
       ?, ?, ?, ?, ?, ?)`,
    [
      id,
      `rcpt_${id}`,
      input.ingestionId ?? null,
      input.dispatched ?? true,
      input.published ?? true,
      input.claimed ? randomUUID() : null,
      input.organizationId,
      input.tenantId,
      input.createdAt,
    ],
  )
  return id
}

async function readScopedIds(
  em: EntityManager,
  table: 'webhooks' | 'webhook_deliveries' | 'webhook_ingestions' | 'webhook_inbound_receipts',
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
    id: `tc-webhooks-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-webhooks-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-WEBHOOKS-RET-001: operational webhooks retention pruner', () => {
  test('prunes terminal data across two tenants, keeps deduplication receipts and active rows, and is idempotent', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const pastDeliveryWindow = new Date(now - DELIVERY_WINDOW_MS - HOUR_MS)
    const insideDeliveryWindow = new Date(now - DELIVERY_WINDOW_MS + HOUR_MS)
    const pastIngestionWindow = new Date(now - INGESTION_WINDOW_MS - HOUR_MS)
    const insideIngestionWindow = new Date(now - INGESTION_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 90 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'a')
      const tenantB = await createTenantFixture(seedEm, 'b')
      fixtures.push(tenantA, tenantB)

      const seedForTenant = async (fixture: TenantFixture) => {
        await insertDelivery(seedEm, { ...fixture, status: 'delivered', updatedAt: pastDeliveryWindow, createdAt: veryOld })
        await insertDelivery(seedEm, { ...fixture, status: 'failed', updatedAt: pastDeliveryWindow, createdAt: veryOld })
        await insertDelivery(seedEm, { ...fixture, status: 'expired', updatedAt: pastDeliveryWindow, createdAt: veryOld })

        const youngDelivered = await insertDelivery(seedEm, { ...fixture, status: 'delivered', updatedAt: insideDeliveryWindow, createdAt: veryOld })
        const youngFailed = await insertDelivery(seedEm, { ...fixture, status: 'failed', updatedAt: insideDeliveryWindow, createdAt: veryOld })
        const youngExpired = await insertDelivery(seedEm, { ...fixture, status: 'expired', updatedAt: insideDeliveryWindow, createdAt: veryOld })
        const oldPending = await insertDelivery(seedEm, { ...fixture, status: 'pending', updatedAt: veryOld, createdAt: veryOld })
        const oldSending = await insertDelivery(seedEm, { ...fixture, status: 'sending', updatedAt: veryOld, createdAt: veryOld })

        const oldProcessed = await insertIngestion(seedEm, { ...fixture, status: 'processed', updatedAt: pastIngestionWindow, createdAt: veryOld })
        await insertIngestion(seedEm, { ...fixture, status: 'failed', updatedAt: pastIngestionWindow, createdAt: veryOld })
        await insertIngestion(seedEm, { ...fixture, status: 'duplicate', updatedAt: pastIngestionWindow, createdAt: veryOld })

        const youngProcessed = await insertIngestion(seedEm, { ...fixture, status: 'processed', updatedAt: insideIngestionWindow, createdAt: veryOld })
        const youngFailedIng = await insertIngestion(seedEm, { ...fixture, status: 'failed', updatedAt: insideIngestionWindow, createdAt: veryOld })
        const youngDuplicate = await insertIngestion(seedEm, { ...fixture, status: 'duplicate', updatedAt: insideIngestionWindow, createdAt: veryOld })
        const oldReceived = await insertIngestion(seedEm, { ...fixture, status: 'received', updatedAt: veryOld, createdAt: veryOld })
        const oldProcessing = await insertIngestion(seedEm, { ...fixture, status: 'processing', updatedAt: veryOld, createdAt: veryOld })

        const oldReceipt = await insertInboundReceipt(seedEm, { ...fixture, ingestionId: oldProcessed, createdAt: veryOld })
        const recentReceipt = await insertInboundReceipt(seedEm, { ...fixture, ingestionId: youngProcessed, createdAt: insideIngestionWindow })
        const pendingDispatch = await insertInboundReceipt(seedEm, { ...fixture, createdAt: veryOld, dispatched: false })
        const pendingPublish = await insertInboundReceipt(seedEm, { ...fixture, createdAt: veryOld, published: false })
        const inFlight = await insertInboundReceipt(seedEm, { ...fixture, createdAt: veryOld, claimed: true })

        return {
          keptDeliveries: [youngDelivered, youngFailed, youngExpired, oldPending, oldSending],
          keptIngestions: [youngProcessed, youngFailedIng, youngDuplicate, oldReceived, oldProcessing],
          keptReceipts: [oldReceipt, recentReceipt, pendingDispatch, pendingPublish, inFlight],
        }
      }

      const seededA = await seedForTenant(tenantA)
      const seededB = await seedForTenant(tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      const webhooksWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/webhooks/modules/webhooks/workers/retention-prune',
      )

      await withEnvVars(
        {
          [WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]: undefined,
          [WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]: undefined,
        },
        async () => {
          const ctx = makeWorkerContext(container)

          // Cross-module payload isolation: non-webhooks module payload must be a no-op.
          await webhooksWorker.default(makeWorkerJob({ module: 'auth' }), ctx)
          expect(await readScopedIds(getEm(container), 'webhook_deliveries', tenantIds)).toHaveLength(16)
          expect(await readScopedIds(getEm(container), 'webhook_ingestions', tenantIds)).toHaveLength(16)
          expect(await readScopedIds(getEm(container), 'webhook_inbound_receipts', tenantIds)).toHaveLength(10)

          // Run webhooks retention pruner.
          await webhooksWorker.default(makeWorkerJob({ module: WEBHOOKS_MODULE_ID }), ctx)

          const expectedDeliveries = [...seededA.keptDeliveries, ...seededB.keptDeliveries].sort()
          const expectedIngestions = [...seededA.keptIngestions, ...seededB.keptIngestions].sort()
          const expectedReceipts = [...seededA.keptReceipts, ...seededB.keptReceipts].sort()

          expect(await readScopedIds(getEm(container), 'webhook_deliveries', tenantIds)).toEqual(expectedDeliveries)
          expect(await readScopedIds(getEm(container), 'webhook_ingestions', tenantIds)).toEqual(expectedIngestions)
          expect(await readScopedIds(getEm(container), 'webhook_inbound_receipts', tenantIds)).toEqual(expectedReceipts)
          expect(await readScopedIds(getEm(container), 'webhooks', tenantIds)).toEqual(
            [tenantA.webhookId, tenantB.webhookId].sort(),
          )

          // Second run (with scheduler envelope fields) changes nothing.
          await webhooksWorker.default(
            makeWorkerJob({
              module: WEBHOOKS_MODULE_ID,
              tenantId: null,
              organizationId: null,
              _idempotencyKey: `sched-webhooks-${randomUUID()}`,
            }),
            ctx,
          )

          expect(await readScopedIds(getEm(container), 'webhook_deliveries', tenantIds)).toEqual(expectedDeliveries)
          expect(await readScopedIds(getEm(container), 'webhook_ingestions', tenantIds)).toEqual(expectedIngestions)
          expect(await readScopedIds(getEm(container), 'webhook_inbound_receipts', tenantIds)).toEqual(expectedReceipts)
        },
      )
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('setting each env var to 0 disables pruning for that table across both tenants', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const veryOld = new Date(Date.now() - 90 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'opt-a')
      const tenantB = await createTenantFixture(seedEm, 'opt-b')
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      const deliveryIds = [
        await insertDelivery(seedEm, { ...tenantA, status: 'delivered', updatedAt: veryOld }),
        await insertDelivery(seedEm, { ...tenantB, status: 'failed', updatedAt: veryOld }),
      ].sort()
      const ingestionIds = [
        await insertIngestion(seedEm, { ...tenantA, status: 'processed', updatedAt: veryOld }),
        await insertIngestion(seedEm, { ...tenantB, status: 'duplicate', updatedAt: veryOld }),
      ].sort()
      const receiptIds = [
        await insertInboundReceipt(seedEm, { ...tenantA, createdAt: veryOld }),
        await insertInboundReceipt(seedEm, { ...tenantB, createdAt: veryOld }),
      ].sort()

      const webhooksWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/webhooks/modules/webhooks/workers/retention-prune',
      )

      await withEnvVars(
        {
          [WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]: '0',
          [WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]: '0',
        },
        async () => {
          const ctx = makeWorkerContext(container)
          await webhooksWorker.default(makeWorkerJob({ module: WEBHOOKS_MODULE_ID }), ctx)

          expect(await readScopedIds(getEm(container), 'webhook_deliveries', tenantIds)).toEqual(deliveryIds)
          expect(await readScopedIds(getEm(container), 'webhook_ingestions', tenantIds)).toEqual(ingestionIds)
          expect(await readScopedIds(getEm(container), 'webhook_inbound_receipts', tenantIds)).toEqual(receiptIds)
        },
      )
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('bounded batching drains across coalesced continuation payloads', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const oldAt = new Date(Date.now() - 45 * DAY_MS)
    const freshAt = new Date(Date.now() - 2 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'batch-a')
      const tenantB = await createTenantFixture(seedEm, 'batch-b')
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      for (let i = 0; i < 3; i += 1) {
        await insertDelivery(seedEm, { ...tenantA, status: 'delivered', updatedAt: oldAt })
        await insertIngestion(seedEm, { ...tenantA, status: 'processed', updatedAt: oldAt })
      }
      for (let i = 0; i < 2; i += 1) {
        await insertDelivery(seedEm, { ...tenantB, status: 'expired', updatedAt: oldAt })
        await insertIngestion(seedEm, { ...tenantB, status: 'failed', updatedAt: oldAt })
      }

      const keptDelivery = await insertDelivery(seedEm, { ...tenantA, status: 'sending', updatedAt: oldAt })
      const keptFreshDelivery = await insertDelivery(seedEm, { ...tenantB, status: 'delivered', updatedAt: freshAt })
      const keptIngestion = await insertIngestion(seedEm, { ...tenantA, status: 'received', updatedAt: oldAt })
      const keptFreshIngestion = await insertIngestion(seedEm, { ...tenantB, status: 'processed', updatedAt: freshAt })

      const webhooksWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/webhooks/modules/webhooks/workers/retention-prune',
      )

      await withEnvVars(
        {
          [WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]: '30',
          [WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]: '30',
        },
        async () => {
          const ctx = makeWorkerContext(container)
          const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
          const continuationQueue = {
            enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
              queued.push({ payload, options })
            },
          }

          const first = await webhooksWorker.handleWebhooksRetentionPruneJob(
            makeWorkerJob({ module: WEBHOOKS_MODULE_ID }),
            ctx,
            { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
          )
          expect(first?.hasMore).toBe(true)
          expect(first?.continuationQueued).toBe(true)
          expect(queued).toEqual([
            {
              payload: { module: WEBHOOKS_MODULE_ID },
              options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${WEBHOOKS_MODULE_ID}` } },
            },
          ])

          let rounds = 1
          while (queued.length > 0 && rounds < 15) {
            const next = queued.shift()!
            rounds += 1
            await webhooksWorker.handleWebhooksRetentionPruneJob(
              makeWorkerJob(next.payload),
              ctx,
              { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
            )
          }

          expect(queued).toHaveLength(0)
          expect(await readScopedIds(getEm(container), 'webhook_deliveries', tenantIds)).toEqual(
            [keptDelivery, keptFreshDelivery].sort(),
          )
          expect(await readScopedIds(getEm(container), 'webhook_ingestions', tenantIds)).toEqual(
            [keptIngestion, keptFreshIngestion].sort(),
          )
        },
      )
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('setup.seedDefaults registers system schedule for webhooks and preserves administrator disabled state', async ({ appRuntime }) => {
    const container = await appRuntime()
    test.skip(
      typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService'),
      'schedulerService is not registered in this app runtime',
    )

    const scheduleId = stableScheduleUuid(WEBHOOKS_RETENTION_SCHEDULE_KEY)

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

    const beforeRows = await getEm(container).execute<ScheduleRow[]>(
      `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
         from scheduled_jobs where id = ?`,
      [scheduleId],
    )
    const previous = beforeRows[0]

    try {
      const webhooksSetup = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/webhooks/modules/webhooks/setup',
      )

      const seedCtx1 = {
        container,
        em: container.resolve<EntityManager>('em'),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      }
      await webhooksSetup.setup.seedDefaults?.(seedCtx1)

      const [registered] = await getEm(container).execute<ScheduleRow[]>(
        `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
           from scheduled_jobs where id = ?`,
        [scheduleId],
      )

      expect(registered).toMatchObject({
        scope_type: 'system',
        schedule_type: 'cron',
        schedule_value: '0 3 * * *',
        timezone: 'UTC',
        target_queue: RETENTION_PRUNE_QUEUE,
        target_payload: { module: WEBHOOKS_MODULE_ID },
        source_module: WEBHOOKS_MODULE_ID,
      })

      // Simulate administrator disabling the schedule.
      await getEm(container).execute(
        'update scheduled_jobs set is_enabled = false where id = ?',
        [scheduleId],
      )

      const seedCtx2 = {
        container,
        em: container.resolve<EntityManager>('em'),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      }
      await webhooksSetup.setup.seedDefaults?.(seedCtx2)

      const [afterRerun] = await getEm(container).execute<Array<{ id: string; is_enabled: boolean }>>(
        'select id, is_enabled from scheduled_jobs where id = ?',
        [scheduleId],
      )
      expect(afterRerun?.is_enabled).toBe(false)
    } finally {
      const cleanupEm = getEm(container)
      if (previous) {
        await cleanupEm.execute(
          'update scheduled_jobs set is_enabled = ? where id = ?',
          [previous.is_enabled, scheduleId],
        )
      } else {
        await cleanupEm.execute('delete from scheduled_jobs where id = ?', [scheduleId])
      }
    }
  })
})
