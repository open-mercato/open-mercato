/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { QueuedJob } from '@open-mercato/queue'
import { attachTrustedAuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import { SyncCursor, SyncMapping, SyncRun, SyncSchedule } from '../../data/entities'
import {
  DATA_SYNC_MODULE_ID,
  DATA_SYNC_RETENTION_SCHEDULE_KEY,
  DEFAULT_SYNC_RUNS_RETENTION_DAYS,
  SYNC_RUNS_RETENTION_ENV_VAR,
} from '../../lib/retention'
import { createSyncRunService } from '../../lib/sync-run-service'
import {
  DATA_SYNC_RETENTION_INDEXES,
  Migration20261214233000_data_sync_retention_indexes,
} from '../../migrations/Migration20261214233000_data_sync_retention_indexes'
import { setup as dataSyncSetup } from '../../setup'
import dataSyncRetentionHandle, { handleDataSyncRetentionPruneJob } from '../retention-prune'

let activeContainerForRoutes: {
  hasRegistration?: (name: string) => boolean
  resolve: (name: string) => unknown
} | null = null

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/di/container'),
  createRequestContainer: jest.fn(async () => {
    if (!activeContainerForRoutes) {
      throw new Error('[internal] Test route container not configured')
    }
    return activeContainerForRoutes
  }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const RETENTION_WINDOW_MS = DEFAULT_SYNC_RUNS_RETENTION_DAYS * DAY_MS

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
    id: `pg-data-sync-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describeWithPostgres('TC-DATA-SYNC-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    syncRuns: process.env[SYNC_RUNS_RETENTION_ENV_VAR],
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
      jobId: `pg-data-sync-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  function configureRouteContainer() {
    activeContainerForRoutes = {
      hasRegistration: (name: string) =>
        name === 'dataSyncRunService' || name === 'integrationStateService',
      resolve: (name: string) => {
        if (name === 'dataSyncRunService') return createSyncRunService(fork())
        if (name === 'integrationStateService') {
          return { isEnabled: async () => true }
        }
        if (name === 'progressService') return null
        throw new Error(`[internal] unexpected route resolve(${name})`)
      },
    }
  }

  function makeAuthenticatedRequest(
    url: string,
    method: 'GET' | 'POST',
    scope: { tenantId: string; organizationId: string },
    body?: Record<string, unknown>,
  ): Request {
    const req = new Request(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
    return attachTrustedAuthContext(req, {
      status: 'authenticated',
      auth: {
        sub: randomUUID(),
        tenantId: scope.tenantId,
        orgId: scope.organizationId,
        isSuperAdmin: true,
        roles: ['superadmin'],
      },
    })
  }

  async function seedTenantSupportRows(label: string) {
    const f = fork()
    const now = new Date()
    const veryOld = new Date(now.getTime() - 180 * DAY_MS)
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const integrationId = `sync_ret_${label}_${tenantId.slice(0, 8)}`
    const cursorId = randomUUID()
    const mappingId = randomUUID()
    const scheduleId = randomUUID()

    await f.execute(
      `insert into sync_cursors
        (id, integration_id, entity_type, direction, cursor, organization_id, tenant_id, updated_at)
       values (?, ?, 'catalog.product', 'import', 'cursor-durable-1', ?, ?, ?)`,
      [cursorId, integrationId, organizationId, tenantId, veryOld],
    )
    await f.execute(
      `insert into sync_mappings
        (id, integration_id, entity_type, mapping, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, 'catalog.product', '{"sku":"code"}'::jsonb, ?, ?, ?, ?)`,
      [mappingId, integrationId, organizationId, tenantId, veryOld, veryOld],
    )
    await f.execute(
      `insert into sync_schedules
        (id, integration_id, entity_type, direction, schedule_type, schedule_value, timezone,
         full_sync, is_enabled, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, 'catalog.product', 'import', 'cron', '0 4 * * *', 'UTC',
         false, true, ?, ?, ?, ?)`,
      [scheduleId, integrationId, organizationId, tenantId, veryOld, veryOld],
    )

    return { tenantId, organizationId, integrationId, cursorId, mappingId, scheduleId }
  }

  async function insertSyncRun(input: {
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
  }): Promise<string> {
    const id = randomUUID()
    const createdAt = input.createdAt ?? input.updatedAt
    await fork().execute(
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

  async function readIds(
    table: 'sync_runs' | 'sync_cursors' | 'sync_mappings' | 'sync_schedules',
  ): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(`select id from ${table} order by id asc`)
    return rows.map((row) => row.id)
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'data_sync_ret_pg_test',
        POSTGRES_USER: 'data_sync_ret_pg_test',
        POSTGRES_PASSWORD: 'data_sync_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'data_sync_ret_pg_test',
      user: 'data_sync_ret_pg_test',
      password: 'data_sync_ret_pg_test',
      entities: [SyncRun, SyncCursor, SyncMapping, SyncSchedule],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[SYNC_RUNS_RETENTION_ENV_VAR]
    activeContainerForRoutes = null
    const f = fork()
    await f.execute('delete from sync_runs')
    await f.execute('delete from sync_cursors')
    await f.execute('delete from sync_mappings')
    await f.execute('delete from sync_schedules')
  })

  afterAll(async () => {
    activeContainerForRoutes = null
    if (savedEnv.syncRuns === undefined) delete process.env[SYNC_RUNS_RETENTION_ENV_VAR]
    else process.env[SYNC_RUNS_RETENTION_ENV_VAR] = savedEnv.syncRuns
    if (savedEnv.encryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = savedEnv.encryption

    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('prunes old terminal sync_runs (including soft-deleted) across two tenants, preserves active/young runs and config tables, returns 404 on retry of pruned id, and is idempotent', async () => {
    const tenantA = await seedTenantSupportRows('a')
    const tenantB = await seedTenantSupportRows('b')
    const now = Date.now()
    const pastWindow = new Date(now - RETENTION_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - RETENTION_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 180 * DAY_MS)

    const seedPerTenant = async (t: typeof tenantA) => {
      // Eligible terminal runs past 90d window (live + soft-deleted)
      const oldCompleted = await insertSyncRun({ ...t, status: 'completed', updatedAt: pastWindow, createdAt: veryOld })
      const oldFailed = await insertSyncRun({
        ...t,
        status: 'failed',
        updatedAt: pastWindow,
        createdAt: veryOld,
        lastError: 'upstream timeout',
      })
      const oldCancelled = await insertSyncRun({ ...t, status: 'cancelled', updatedAt: pastWindow, createdAt: veryOld })
      const oldSoftDeletedCompleted = await insertSyncRun({
        ...t,
        status: 'completed',
        updatedAt: pastWindow,
        createdAt: veryOld,
        deletedAt: pastWindow,
      })
      const oldSoftDeletedFailed = await insertSyncRun({
        ...t,
        status: 'failed',
        updatedAt: veryOld,
        createdAt: veryOld,
        deletedAt: veryOld,
      })
      const oldSoftDeletedCancelled = await insertSyncRun({
        ...t,
        status: 'cancelled',
        updatedAt: pastWindow,
        createdAt: veryOld,
        deletedAt: pastWindow,
      })

      // Kept: young terminal runs (even when created_at is 180d old — age anchor is updated_at)
      // including a young soft-deleted terminal run, plus all active/non-terminal states regardless of age.
      const youngCompleted = await insertSyncRun({ ...t, status: 'completed', updatedAt: insideWindow, createdAt: veryOld })
      const youngFailed = await insertSyncRun({ ...t, status: 'failed', updatedAt: insideWindow, createdAt: veryOld })
      const youngCancelled = await insertSyncRun({ ...t, status: 'cancelled', updatedAt: insideWindow, createdAt: veryOld })
      const youngSoftDeletedCompleted = await insertSyncRun({
        ...t,
        status: 'completed',
        updatedAt: insideWindow,
        createdAt: veryOld,
        deletedAt: insideWindow,
      })
      const oldPending = await insertSyncRun({
        ...t,
        entityType: 'sales.order',
        status: 'pending',
        updatedAt: veryOld,
        createdAt: veryOld,
      })
      const oldRunning = await insertSyncRun({
        ...t,
        entityType: 'catalog.product',
        status: 'running',
        cursor: 'cursor-running-42',
        updatedAt: veryOld,
        createdAt: veryOld,
      })
      const oldPaused = await insertSyncRun({
        ...t,
        entityType: 'customers.person',
        status: 'paused',
        cursor: 'cursor-paused-7',
        updatedAt: veryOld,
        createdAt: veryOld,
      })
      const oldSoftDeletedRunning = await insertSyncRun({
        ...t,
        entityType: 'customers.company',
        status: 'running',
        updatedAt: veryOld,
        createdAt: veryOld,
        deletedAt: veryOld,
      })

      return {
        prunedIds: [
          oldCompleted,
          oldFailed,
          oldCancelled,
          oldSoftDeletedCompleted,
          oldSoftDeletedFailed,
          oldSoftDeletedCancelled,
        ],
        oldFailed,
        oldRunning,
        oldPaused,
        oldPending,
        youngFailed,
        keptIds: [
          youngCompleted,
          youngFailed,
          youngCancelled,
          youngSoftDeletedCompleted,
          oldPending,
          oldRunning,
          oldPaused,
          oldSoftDeletedRunning,
        ],
      }
    }

    const a = await seedPerTenant(tenantA)
    const b = await seedPerTenant(tenantB)
    const ctx = makeContext()

    // Cross-module payload isolation: another module's job touches nothing.
    await dataSyncRetentionHandle(makeJob({ module: 'auth' }), ctx)
    expect(await readIds('sync_runs')).toHaveLength(28)

    // Run data_sync operational retention pruner.
    await dataSyncRetentionHandle(makeJob({ module: DATA_SYNC_MODULE_ID }), ctx)

    const expectedKeptRuns = [...a.keptIds, ...b.keptIds].sort()
    expect(await readIds('sync_runs')).toEqual(expectedKeptRuns)

    // Non-pruned configuration/state tables remain completely untouched.
    expect(await readIds('sync_cursors')).toEqual([tenantA.cursorId, tenantB.cursorId].sort())
    expect(await readIds('sync_mappings')).toEqual([tenantA.mappingId, tenantB.mappingId].sort())
    expect(await readIds('sync_schedules')).toEqual([tenantA.scheduleId, tenantB.scheduleId].sort())

    // Active sync readback in both tenants via SyncRunService and API route handlers.
    const runServiceA = createSyncRunService(fork())
    const runningA = await runServiceA.getRun(a.oldRunning, tenantA)
    expect(runningA?.status).toBe('running')
    expect(runningA?.cursor).toBe('cursor-running-42')
    const pausedA = await runServiceA.getRun(a.oldPaused, tenantA)
    expect(pausedA?.status).toBe('paused')
    expect(pausedA?.cursor).toBe('cursor-paused-7')
    const overlapA = await runServiceA.findRunningOverlap(tenantA.integrationId, 'catalog.product', 'import', tenantA)
    expect(overlapA?.id).toBe(a.oldRunning)
    expect(await runServiceA.getRun(a.oldFailed, tenantA)).toBeNull()

    const runServiceB = createSyncRunService(fork())
    const runningB = await runServiceB.getRun(b.oldRunning, tenantB)
    expect(runningB?.status).toBe('running')
    const pausedB = await runServiceB.getRun(b.oldPaused, tenantB)
    expect(pausedB?.status).toBe('paused')
    const overlapB = await runServiceB.findRunningOverlap(tenantB.integrationId, 'catalog.product', 'import', tenantB)
    expect(overlapB?.id).toBe(b.oldRunning)
    expect(await runServiceB.getRun(b.oldFailed, tenantB)).toBeNull()

    // Route-level active sync readback (GET /api/data_sync/runs/[id]) and retry 404 on pruned id.
    configureRouteContainer()
    const [retryRoute, detailRoute] = await Promise.all([
      import('../../api/runs/[id]/retry'),
      import('../../api/runs/[id]/route'),
    ])

    const activeDetailResA = await detailRoute.GET(
      makeAuthenticatedRequest(`http://localhost/api/data_sync/runs/${a.oldRunning}`, 'GET', tenantA),
      { params: { id: a.oldRunning } },
    )
    expect(activeDetailResA.status).toBe(200)
    expect(await activeDetailResA.json()).toMatchObject({
      id: a.oldRunning,
      status: 'running',
      cursor: 'cursor-running-42',
    })

    const activeDetailResB = await detailRoute.GET(
      makeAuthenticatedRequest(`http://localhost/api/data_sync/runs/${b.oldPaused}`, 'GET', tenantB),
      { params: { id: b.oldPaused } },
    )
    expect(activeDetailResB.status).toBe(200)
    expect(await activeDetailResB.json()).toMatchObject({
      id: b.oldPaused,
      status: 'paused',
      cursor: 'cursor-paused-7',
    })

    const retryPrunedResA = await retryRoute.POST(
      makeAuthenticatedRequest(`http://localhost/api/data_sync/runs/${a.oldFailed}/retry`, 'POST', tenantA, { fromBeginning: false }),
      { params: { id: a.oldFailed } },
    )
    expect(retryPrunedResA.status).toBe(404)
    expect(await retryPrunedResA.json()).toEqual({ error: 'Run not found' })

    const retryPrunedResB = await retryRoute.POST(
      makeAuthenticatedRequest(`http://localhost/api/data_sync/runs/${b.oldFailed}/retry`, 'POST', tenantB, { fromBeginning: false }),
      { params: { id: b.oldFailed } },
    )
    expect(retryPrunedResB.status).toBe(404)
    expect(await retryPrunedResB.json()).toEqual({ error: 'Run not found' })

    // Second run (with scheduler envelope fields) is an exact idempotent no-op.
    const secondRun = await handleDataSyncRetentionPruneJob(
      makeJob({
        module: DATA_SYNC_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: `rerun-data-sync-${randomUUID()}`,
      }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(secondRun?.totalAffected).toBe(0)
    expect(secondRun?.errors).toEqual([])
    expect(await readIds('sync_runs')).toEqual(expectedKeptRuns)
  })

  it('honors OM_DATA_SYNC_SYNC_RUNS_RETENTION_DAYS=0 opt-off across both tenants', async () => {
    const tenantA = await seedTenantSupportRows('opt-a')
    const tenantB = await seedTenantSupportRows('opt-b')
    const veryOld = new Date(Date.now() - 180 * DAY_MS)

    const runIds = [
      await insertSyncRun({ ...tenantA, status: 'completed', updatedAt: veryOld }),
      await insertSyncRun({ ...tenantA, status: 'failed', updatedAt: veryOld, deletedAt: veryOld }),
      await insertSyncRun({ ...tenantB, status: 'cancelled', updatedAt: veryOld }),
      await insertSyncRun({ ...tenantB, status: 'failed', updatedAt: veryOld }),
    ].sort()

    process.env[SYNC_RUNS_RETENTION_ENV_VAR] = '0'
    const res = await handleDataSyncRetentionPruneJob(
      makeJob({ module: DATA_SYNC_MODULE_ID }),
      makeContext(),
      { continuationQueue: null, logReport: false },
    )

    expect(res?.results[0]?.disabled).toBe(true)
    expect(res?.totalAffected).toBe(0)
    expect(await readIds('sync_runs')).toEqual(runIds)
  })

  it('drains bounded batches across coalesced continuations for both tenants', async () => {
    const tenantA = await seedTenantSupportRows('batch-a')
    const tenantB = await seedTenantSupportRows('batch-b')
    const oldAt = new Date(Date.now() - 120 * DAY_MS)
    const freshAt = new Date(Date.now() - 10 * DAY_MS)

    for (let i = 0; i < 3; i += 1) {
      await insertSyncRun({ ...tenantA, status: i === 2 ? 'cancelled' : 'completed', updatedAt: oldAt })
    }
    for (let i = 0; i < 2; i += 1) {
      await insertSyncRun({ ...tenantB, status: 'failed', updatedAt: oldAt, deletedAt: i === 1 ? oldAt : null })
    }

    const keptRunning = await insertSyncRun({ ...tenantA, status: 'running', updatedAt: oldAt })
    const keptPaused = await insertSyncRun({ ...tenantB, status: 'paused', updatedAt: oldAt })
    const keptFresh = await insertSyncRun({ ...tenantB, status: 'completed', updatedAt: freshAt })

    const ctx = makeContext()
    const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const continuationQueue = {
      enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
        queued.push({ payload, options })
      },
    }

    const first = await handleDataSyncRetentionPruneJob(
      makeJob({ module: DATA_SYNC_MODULE_ID }),
      ctx,
      { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
    )
    expect(first?.hasMore).toBe(true)
    expect(first?.continuationQueued).toBe(true)
    expect(first?.totalAffected).toBe(2)
    expect(queued).toEqual([
      {
        payload: { module: DATA_SYNC_MODULE_ID },
        options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${DATA_SYNC_MODULE_ID}` } },
      },
    ])

    let rounds = 1
    while (queued.length > 0 && rounds < 10) {
      const next = queued.shift()!
      rounds += 1
      await handleDataSyncRetentionPruneJob(
        makeJob(next.payload),
        ctx,
        { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
      )
    }

    expect(queued).toHaveLength(0)
    expect(await readIds('sync_runs')).toEqual([keptRunning, keptPaused, keptFresh].sort())
  })

  it('applies and rolls back concurrent non-transactional partial index migration cleanly', async () => {
    const migration = Object.create(
      Migration20261214233000_data_sync_retention_indexes.prototype,
    ) as Migration20261214233000_data_sync_retention_indexes
    expect(migration.isTransactional()).toBe(false)

    const upSql = collectMigrationSql(Migration20261214233000_data_sync_retention_indexes, 'up')
    const downSql = collectMigrationSql(Migration20261214233000_data_sync_retention_indexes, 'down')
    const expectedIndexes = DATA_SYNC_RETENTION_INDEXES.map((entry) => entry.name)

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

    // Roll back with down(), verify removed, then restore with up().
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

  it('registers the system schedule idempotently from data_sync setup without re-enabling disabled schedules', async () => {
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

    await dataSyncSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    const scheduleId = stableScheduleUuid(DATA_SYNC_RETENTION_SCHEDULE_KEY)
    expect(schedules.get(scheduleId)).toMatchObject({
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: DATA_SYNC_MODULE_ID },
      sourceModule: DATA_SYNC_MODULE_ID,
      isEnabled: true,
    })

    schedules.get(scheduleId)!.isEnabled = false

    await dataSyncSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
  })
})
