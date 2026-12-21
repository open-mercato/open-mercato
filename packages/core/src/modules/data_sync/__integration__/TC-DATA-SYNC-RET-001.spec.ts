import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import type { attachTrustedAuthContext } from '@open-mercato/shared/lib/auth/server'
import type { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import type { SyncRun } from '../data/entities'
import {
  DATA_SYNC_MODULE_ID,
  DATA_SYNC_RETENTION_SCHEDULE_KEY,
  DEFAULT_SYNC_RUNS_RETENTION_DAYS,
  SYNC_RUNS_RETENTION_ENV_VAR,
} from '../lib/retention'
import type { SyncRunService } from '../lib/sync-run-service'

export const integrationMeta = {
  dependsOnModules: ['data_sync'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const RETENTION_WINDOW_MS = DEFAULT_SYNC_RUNS_RETENTION_DAYS * DAY_MS

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [
    async ({}, use) => {
      const { installNextSubpathResolveHook } = await importFromAppRuntime<
        typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
      >('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
      installNextSubpathResolveHook()
      const [{ bootstrapFromAppRoot }, { createRequestContainer: createRuntimeContainer }] =
        await Promise.all([
          importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
            '@open-mercato/shared/lib/bootstrap/dynamicLoader',
          ),
          importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
            '@open-mercato/shared/lib/di/container',
          ),
        ])
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRuntimeContainer)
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
  integrationId: string
  cursorId: string
  mappingId: string
  scheduleId: string
}

function getEm(container: Awaited<ReturnType<typeof createRequestContainer>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

async function createTenantFixture(em: EntityManager, label: string): Promise<TenantFixture> {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const userId = randomUUID()
  const integrationId = `tc_data_sync_ret_${label}_${tenantId.slice(0, 8)}`
  const cursorId = randomUUID()
  const mappingId = randomUUID()
  const scheduleId = randomUUID()
  const now = new Date()
  const veryOld = new Date(now.getTime() - 180 * DAY_MS)

  await em.execute(
    `insert into tenants (id, name, is_active, created_at, updated_at)
     values (?, ?, true, ?, ?)`,
    [tenantId, `tc-data-sync-ret-${label}-${tenantId.slice(0, 8)}`, now, now],
  )
  await em.execute(
    `insert into organizations
      (id, tenant_id, name, is_active, depth, ancestor_ids, child_ids, descendant_ids, created_at, updated_at)
     values (?, ?, ?, true, 0, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, ?, ?)`,
    [organizationId, tenantId, `tc-data-sync-ret-org-${label}`, now, now],
  )
  await em.execute(
    `insert into users (id, tenant_id, organization_id, email, name, is_confirmed, kind, created_at, updated_at)
     values (?, ?, ?, ?, ?, true, 'human', ?, ?)`,
    [userId, tenantId, organizationId, `tc-ds-ret-${label}-${userId.slice(0, 8)}@example.invalid`, `DS Ret ${label}`, now, now],
  )
  await em.execute(
    `insert into sync_cursors
      (id, integration_id, entity_type, direction, cursor, organization_id, tenant_id, updated_at)
     values (?, ?, 'catalog.product', 'import', 'cursor-durable-1', ?, ?, ?)`,
    [cursorId, integrationId, organizationId, tenantId, veryOld],
  )
  await em.execute(
    `insert into sync_mappings
      (id, integration_id, entity_type, mapping, organization_id, tenant_id, created_at, updated_at)
     values (?, ?, 'catalog.product', '{"sku":"code"}'::jsonb, ?, ?, ?, ?)`,
    [mappingId, integrationId, organizationId, tenantId, veryOld, veryOld],
  )
  await em.execute(
    `insert into sync_schedules
      (id, integration_id, entity_type, direction, schedule_type, schedule_value, timezone,
       full_sync, is_enabled, organization_id, tenant_id, created_at, updated_at)
     values (?, ?, 'catalog.product', 'import', 'cron', '0 4 * * *', 'UTC',
       false, true, ?, ?, ?, ?)`,
    [scheduleId, integrationId, organizationId, tenantId, veryOld, veryOld],
  )

  return { tenantId, organizationId, userId, integrationId, cursorId, mappingId, scheduleId }
}

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  fixtures: TenantFixture[],
): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const placeholders = tenantIds.map(() => '?').join(', ')
  const em = getEm(container)
  await em.execute(`delete from sync_runs where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from sync_cursors where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from sync_mappings where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from sync_schedules where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from users where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from organizations where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from tenants where id in (${placeholders})`, tenantIds)
}

async function insertSyncRun(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    integrationId: string
    entityType?: string
    direction?: 'import' | 'export'
    status: SyncRun['status']
    updatedAt: Date
    createdAt?: Date
    deletedAt?: Date | null
    cursor?: string | null
    lastError?: string | null
  },
): Promise<string> {
  const id = randomUUID()
  const createdAt = input.createdAt ?? input.updatedAt
  await em.execute(
    `insert into sync_runs
      (id, integration_id, entity_type, direction, status, cursor, initial_cursor,
       created_count, updated_count, skipped_count, failed_count, batches_completed,
       last_error, organization_id, tenant_id, created_at, updated_at, deleted_at)
     values (?, ?, ?, ?, ?, ?, null,
       1, 2, 0, 0, 1,
       ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.integrationId,
      input.entityType ?? 'catalog.product',
      input.direction ?? 'import',
      input.status,
      input.cursor ?? null,
      input.lastError ?? null,
      input.organizationId,
      input.tenantId,
      createdAt,
      input.updatedAt,
      input.deletedAt ?? null,
    ],
  )
  return id
}

async function readScopedIds(
  em: EntityManager,
  table: 'sync_runs' | 'sync_cursors' | 'sync_mappings' | 'sync_schedules',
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
    id: `tc-data-sync-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-data-sync-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

function makeTrustedRouteRequest(
  attachAuth: typeof attachTrustedAuthContext,
  url: string,
  method: 'GET' | 'POST',
  fixture: TenantFixture,
  body?: Record<string, unknown>,
): Request {
  const req = new Request(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  return attachAuth(req, {
    status: 'authenticated',
    auth: {
      sub: fixture.userId,
      tenantId: fixture.tenantId,
      orgId: fixture.organizationId,
      isSuperAdmin: true,
      roles: ['superadmin'],
    },
  })
}

test.describe('TC-DATA-SYNC-RET-001: operational data_sync sync_runs retention pruner', () => {
  test('prunes old terminal runs (including soft-deleted) across two tenants, keeps active/young runs and config tables, returns 404 on retry of pruned id, and is idempotent', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const pastWindow = new Date(now - RETENTION_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - RETENTION_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 180 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'a')
      const tenantB = await createTenantFixture(seedEm, 'b')
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      const seedPerTenant = async (t: TenantFixture) => {
        const oldCompleted = await insertSyncRun(seedEm, { ...t, status: 'completed', updatedAt: pastWindow, createdAt: veryOld })
        const oldFailed = await insertSyncRun(seedEm, {
          ...t,
          status: 'failed',
          updatedAt: pastWindow,
          createdAt: veryOld,
          lastError: 'upstream timeout',
        })
        const oldCancelled = await insertSyncRun(seedEm, { ...t, status: 'cancelled', updatedAt: pastWindow, createdAt: veryOld })
        const oldSoftDeletedCompleted = await insertSyncRun(seedEm, {
          ...t,
          status: 'completed',
          updatedAt: pastWindow,
          createdAt: veryOld,
          deletedAt: pastWindow,
        })
        const oldSoftDeletedFailed = await insertSyncRun(seedEm, {
          ...t,
          status: 'failed',
          updatedAt: veryOld,
          createdAt: veryOld,
          deletedAt: veryOld,
        })

        const youngCompleted = await insertSyncRun(seedEm, { ...t, status: 'completed', updatedAt: insideWindow, createdAt: veryOld })
        const youngFailed = await insertSyncRun(seedEm, { ...t, status: 'failed', updatedAt: insideWindow, createdAt: veryOld })
        const youngCancelled = await insertSyncRun(seedEm, { ...t, status: 'cancelled', updatedAt: insideWindow, createdAt: veryOld })
        const youngSoftDeleted = await insertSyncRun(seedEm, {
          ...t,
          status: 'completed',
          updatedAt: insideWindow,
          createdAt: veryOld,
          deletedAt: insideWindow,
        })
        const oldPending = await insertSyncRun(seedEm, {
          ...t,
          entityType: 'sales.order',
          status: 'pending',
          updatedAt: veryOld,
          createdAt: veryOld,
        })
        const oldRunning = await insertSyncRun(seedEm, {
          ...t,
          entityType: 'catalog.product',
          status: 'running',
          cursor: 'cursor-running-42',
          updatedAt: veryOld,
          createdAt: veryOld,
        })
        const oldPaused = await insertSyncRun(seedEm, {
          ...t,
          entityType: 'customers.person',
          status: 'paused',
          cursor: 'cursor-paused-7',
          updatedAt: veryOld,
          createdAt: veryOld,
        })

        return {
          oldCompleted,
          oldFailed,
          oldCancelled,
          oldSoftDeletedCompleted,
          oldSoftDeletedFailed,
          oldRunning,
          oldPaused,
          keptIds: [
            youngCompleted,
            youngFailed,
            youngCancelled,
            youngSoftDeleted,
            oldPending,
            oldRunning,
            oldPaused,
          ],
        }
      }

      const a = await seedPerTenant(tenantA)
      const b = await seedPerTenant(tenantB)

      const [dataSyncWorker, retryRoute, detailRoute, authServer] = await Promise.all([
        importFromAppRuntime<typeof import('../workers/retention-prune')>(
          '@open-mercato/core/modules/data_sync/workers/retention-prune',
        ),
        importFromAppRuntime<typeof import('../api/runs/[id]/retry')>(
          '@open-mercato/core/modules/data_sync/api/runs/[id]/retry',
        ),
        importFromAppRuntime<typeof import('../api/runs/[id]/route')>(
          '@open-mercato/core/modules/data_sync/api/runs/[id]/route',
        ),
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/auth/server')>(
          '@open-mercato/shared/lib/auth/server',
        ),
      ])

      await withEnvVars({ [SYNC_RUNS_RETENTION_ENV_VAR]: undefined }, async () => {
        const ctx = makeWorkerContext(container)

        // Unrelated module payload on shared retention-prune queue must touch nothing.
        await dataSyncWorker.default(makeWorkerJob({ module: 'auth' }), ctx)
        expect(await readScopedIds(getEm(container), 'sync_runs', tenantIds)).toHaveLength(24)

        // First data_sync run prunes old terminal runs (including soft-deleted) across both tenants.
        await dataSyncWorker.default(makeWorkerJob({ module: DATA_SYNC_MODULE_ID }), ctx)

        const expectedRuns = [...a.keptIds, ...b.keptIds].sort()
        expect(await readScopedIds(getEm(container), 'sync_runs', tenantIds)).toEqual(expectedRuns)
        expect(await readScopedIds(getEm(container), 'sync_cursors', tenantIds)).toEqual(
          [tenantA.cursorId, tenantB.cursorId].sort(),
        )
        expect(await readScopedIds(getEm(container), 'sync_mappings', tenantIds)).toEqual(
          [tenantA.mappingId, tenantB.mappingId].sort(),
        )
        expect(await readScopedIds(getEm(container), 'sync_schedules', tenantIds)).toEqual(
          [tenantA.scheduleId, tenantB.scheduleId].sort(),
        )

        // Active sync readback via DI service and GET detail route in both tenants.
        const freshContainer = await appRuntime()
        const runService = freshContainer.resolve<SyncRunService>('dataSyncRunService')
        expect((await runService.getRun(a.oldRunning, tenantA))?.status).toBe('running')
        expect((await runService.getRun(a.oldPaused, tenantA))?.status).toBe('paused')
        expect((await runService.findRunningOverlap(tenantA.integrationId, 'catalog.product', 'import', tenantA))?.id).toBe(a.oldRunning)
        expect((await runService.getRun(b.oldRunning, tenantB))?.status).toBe('running')
        expect((await runService.getRun(b.oldPaused, tenantB))?.status).toBe('paused')
        expect((await runService.findRunningOverlap(tenantB.integrationId, 'catalog.product', 'import', tenantB))?.id).toBe(b.oldRunning)

        const detailResA = await detailRoute.GET(
          makeTrustedRouteRequest(authServer.attachTrustedAuthContext, `http://localhost/api/data_sync/runs/${a.oldRunning}`, 'GET', tenantA),
          { params: { id: a.oldRunning } },
        )
        expect(detailResA.status).toBe(200)
        expect(await detailResA.json()).toMatchObject({ id: a.oldRunning, status: 'running', cursor: 'cursor-running-42' })

        // Retry of a pruned run id returns 404.
        const retryPrunedA = await retryRoute.POST(
          makeTrustedRouteRequest(authServer.attachTrustedAuthContext, `http://localhost/api/data_sync/runs/${a.oldFailed}/retry`, 'POST', tenantA, { fromBeginning: false }),
          { params: { id: a.oldFailed } },
        )
        expect(retryPrunedA.status).toBe(404)
        expect(await retryPrunedA.json()).toEqual({ error: 'Run not found' })

        const retryPrunedB = await retryRoute.POST(
          makeTrustedRouteRequest(authServer.attachTrustedAuthContext, `http://localhost/api/data_sync/runs/${b.oldFailed}/retry`, 'POST', tenantB, { fromBeginning: false }),
          { params: { id: b.oldFailed } },
        )
        expect(retryPrunedB.status).toBe(404)
        expect(await retryPrunedB.json()).toEqual({ error: 'Run not found' })

        // Second run with scheduler envelope fields is an idempotent no-op.
        const secondRun = await dataSyncWorker.handleDataSyncRetentionPruneJob(
          makeWorkerJob({
            module: DATA_SYNC_MODULE_ID,
            tenantId: null,
            organizationId: null,
            _idempotencyKey: `tc-data-sync-rerun-${randomUUID()}`,
          }),
          ctx,
          { continuationQueue: null, logReport: false },
        )
        expect(secondRun?.totalAffected).toBe(0)
        expect(secondRun?.errors).toEqual([])
        expect(await readScopedIds(getEm(container), 'sync_runs', tenantIds)).toEqual(expectedRuns)
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('OM_DATA_SYNC_SYNC_RUNS_RETENTION_DAYS=0 disables pruning across both tenants', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const veryOld = new Date(Date.now() - 180 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'opt-a')
      const tenantB = await createTenantFixture(seedEm, 'opt-b')
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      const runIds = [
        await insertSyncRun(seedEm, { ...tenantA, status: 'completed', updatedAt: veryOld }),
        await insertSyncRun(seedEm, { ...tenantA, status: 'failed', updatedAt: veryOld, deletedAt: veryOld }),
        await insertSyncRun(seedEm, { ...tenantB, status: 'cancelled', updatedAt: veryOld }),
      ].sort()

      const dataSyncWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/data_sync/workers/retention-prune',
      )

      await withEnvVars({ [SYNC_RUNS_RETENTION_ENV_VAR]: '0' }, async () => {
        const ctx = makeWorkerContext(container)
        await dataSyncWorker.default(makeWorkerJob({ module: DATA_SYNC_MODULE_ID }), ctx)
        expect(await readScopedIds(getEm(container), 'sync_runs', tenantIds)).toEqual(runIds)
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('bounded batching drains across coalesced continuation payloads', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const oldAt = new Date(Date.now() - 120 * DAY_MS)
    const freshAt = new Date(Date.now() - 10 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'batch-a')
      const tenantB = await createTenantFixture(seedEm, 'batch-b')
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      for (let i = 0; i < 3; i += 1) {
        await insertSyncRun(seedEm, { ...tenantA, status: 'completed', updatedAt: oldAt })
      }
      for (let i = 0; i < 2; i += 1) {
        await insertSyncRun(seedEm, { ...tenantB, status: 'failed', updatedAt: oldAt })
      }

      const keptRunning = await insertSyncRun(seedEm, { ...tenantA, status: 'running', updatedAt: oldAt })
      const keptFresh = await insertSyncRun(seedEm, { ...tenantB, status: 'completed', updatedAt: freshAt })

      const dataSyncWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/data_sync/workers/retention-prune',
      )

      await withEnvVars({ [SYNC_RUNS_RETENTION_ENV_VAR]: '90' }, async () => {
        const ctx = makeWorkerContext(container)
        const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
        const continuationQueue = {
          enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
            queued.push({ payload, options })
          },
        }

        const first = await dataSyncWorker.handleDataSyncRetentionPruneJob(
          makeWorkerJob({ module: DATA_SYNC_MODULE_ID }),
          ctx,
          { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
        )
        expect(first?.hasMore).toBe(true)
        expect(first?.continuationQueued).toBe(true)
        expect(queued).toEqual([
          {
            payload: { module: DATA_SYNC_MODULE_ID },
            options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${DATA_SYNC_MODULE_ID}` } },
          },
        ])

        let rounds = 1
        while (queued.length > 0 && rounds < 15) {
          const next = queued.shift()!
          rounds += 1
          await dataSyncWorker.handleDataSyncRetentionPruneJob(
            makeWorkerJob(next.payload),
            ctx,
            { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
          )
        }

        expect(queued).toHaveLength(0)
        expect(await readScopedIds(getEm(container), 'sync_runs', tenantIds)).toEqual(
          [keptRunning, keptFresh].sort(),
        )
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('setup.seedDefaults registers system schedule for data_sync and preserves administrator disabled state', async ({ appRuntime }) => {
    const container = await appRuntime()
    test.skip(
      typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService'),
      'schedulerService is not registered in this app runtime',
    )

    const scheduleId = stableScheduleUuid(DATA_SYNC_RETENTION_SCHEDULE_KEY)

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
      const dataSyncSetup = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/data_sync/setup',
      )

      await dataSyncSetup.setup.seedDefaults?.({
        container,
        em: container.resolve<EntityManager>('em'),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      })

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
        target_payload: { module: DATA_SYNC_MODULE_ID },
        source_module: DATA_SYNC_MODULE_ID,
      })

      // Simulate administrator disabling the schedule.
      await getEm(container).execute(
        'update scheduled_jobs set is_enabled = false where id = ?',
        [scheduleId],
      )

      await dataSyncSetup.setup.seedDefaults?.({
        container,
        em: container.resolve<EntityManager>('em'),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      })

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
