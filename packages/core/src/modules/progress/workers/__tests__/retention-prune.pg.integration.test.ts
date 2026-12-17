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
import { ProgressJob, type ProgressJobStatus } from '../../data/entities'
import { createProgressService } from '../../lib/progressServiceImpl'
import {
  DEFAULT_PROGRESS_JOBS_RETENTION_DAYS,
  PROGRESS_JOBS_RETENTION_ENV_VAR,
  PROGRESS_MODULE_ID,
  PROGRESS_RETENTION_SCHEDULE_KEY,
} from '../../lib/retention'
import {
  Migration20261214233000_progress_retention_indexes,
  PROGRESS_RETENTION_INDEXES,
} from '../../migrations/Migration20261214233000_progress_retention_indexes'
import { setup as progressSetup } from '../../setup'
import progressRetentionHandle, { handleProgressRetentionPruneJob } from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const JOBS_WINDOW_MS = DEFAULT_PROGRESS_JOBS_RETENTION_DAYS * DAY_MS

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
    id: `pg-progress-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describeWithPostgres('TC-PROGRESS-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    jobs: process.env[PROGRESS_JOBS_RETENTION_ENV_VAR],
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
      jobId: `pg-progress-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function insertProgressJob(input: {
    tenantId: string
    organizationId: string
    status: ProgressJobStatus
    finishedAt?: Date | null
    createdAt?: Date
    updatedAt?: Date
    startedAt?: Date | null
    heartbeatAt?: Date | null
    parentJobId?: string | null
    jobType?: string
    name?: string
  }): Promise<string> {
    const id = randomUUID()
    const createdAt = input.createdAt ?? input.finishedAt ?? new Date()
    const updatedAt = input.updatedAt ?? input.finishedAt ?? createdAt
    await fork().execute(
      `insert into progress_jobs
        (id, job_type, name, status, progress_percent, processed_count, cancellable,
         started_at, heartbeat_at, finished_at, parent_job_id,
         tenant_id, organization_id, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, false, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.jobType ?? 'fixture.progress.retention',
        input.name ?? `Fixture ${input.status} ${id.slice(0, 8)}`,
        input.status,
        input.status === 'completed' ? 100 : input.status === 'running' ? 50 : 0,
        input.status === 'completed' ? 10 : input.status === 'running' ? 5 : 0,
        input.startedAt ?? (input.status === 'pending' ? null : createdAt),
        input.heartbeatAt ?? (input.status === 'running' ? new Date() : null),
        input.finishedAt ?? null,
        input.parentJobId ?? null,
        input.tenantId,
        input.organizationId,
        createdAt,
        updatedAt,
      ],
    )
    return id
  }

  async function readAllJobIds(): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(
      'select id from progress_jobs order by id asc',
    )
    return rows.map((row) => row.id)
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'progress_ret_pg_test',
        POSTGRES_USER: 'progress_ret_pg_test',
        POSTGRES_PASSWORD: 'progress_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'progress_ret_pg_test',
      user: 'progress_ret_pg_test',
      password: 'progress_ret_pg_test',
      entities: [ProgressJob],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[PROGRESS_JOBS_RETENTION_ENV_VAR]
    await fork().execute('delete from progress_jobs')
  })

  afterAll(async () => {
    if (savedEnv.jobs === undefined) delete process.env[PROGRESS_JOBS_RETENTION_ENV_VAR]
    else process.env[PROGRESS_JOBS_RETENTION_ENV_VAR] = savedEnv.jobs

    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('prunes old terminal jobs across two tenants, preserves active/young/parent-with-child rows, drains unblocked parents, keeps active readback working, and is idempotent', async () => {
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }
    const now = Date.now()
    const pastWindow = new Date(now - JOBS_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - JOBS_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 180 * DAY_MS)
    const recentUpdated = new Date(now - HOUR_MS)

    const seedTenant = async (scope: typeof tenantA) => {
      // Eligible standalone terminal jobs past 90d window (even if updated_at is recent -> age anchor is finished_at)
      const oldCompleted = await insertProgressJob({
        ...scope,
        status: 'completed',
        finishedAt: pastWindow,
        createdAt: veryOld,
        updatedAt: recentUpdated,
      })
      const oldFailed = await insertProgressJob({
        ...scope,
        status: 'failed',
        finishedAt: pastWindow,
        createdAt: veryOld,
        updatedAt: recentUpdated,
      })
      const oldCancelled = await insertProgressJob({
        ...scope,
        status: 'cancelled',
        finishedAt: pastWindow,
        createdAt: veryOld,
        updatedAt: recentUpdated,
      })

      // Kept: terminal jobs inside 90d window (even if created_at is very old)
      const youngCompleted = await insertProgressJob({
        ...scope,
        status: 'completed',
        finishedAt: insideWindow,
        createdAt: veryOld,
      })
      const youngFailed = await insertProgressJob({
        ...scope,
        status: 'failed',
        finishedAt: insideWindow,
        createdAt: veryOld,
      })
      const youngCancelled = await insertProgressJob({
        ...scope,
        status: 'cancelled',
        finishedAt: insideWindow,
        createdAt: veryOld,
      })

      // Kept: terminal job with null finished_at (must not be pruned without an age anchor)
      const nullFinishedTerminal = await insertProgressJob({
        ...scope,
        status: 'failed',
        finishedAt: null,
        createdAt: veryOld,
        updatedAt: veryOld,
      })

      // Kept: active pending & running jobs even when created_at/updated_at are very old
      const activePending = await insertProgressJob({
        ...scope,
        status: 'pending',
        finishedAt: null,
        createdAt: veryOld,
        updatedAt: veryOld,
      })
      const activeRunning = await insertProgressJob({
        ...scope,
        status: 'running',
        finishedAt: null,
        createdAt: veryOld,
        updatedAt: veryOld,
        heartbeatAt: new Date(now),
      })

      // Parent/child case 1: old terminal parent with a RUNNING child + an old terminal child.
      // Old terminal child is pruned; parent MUST stay while the running child exists.
      const parentWithRunningChild = await insertProgressJob({
        ...scope,
        status: 'completed',
        finishedAt: pastWindow,
        createdAt: veryOld,
      })
      const runningChild = await insertProgressJob({
        ...scope,
        status: 'running',
        finishedAt: null,
        createdAt: veryOld,
        updatedAt: veryOld,
        parentJobId: parentWithRunningChild,
        heartbeatAt: new Date(now),
      })
      await insertProgressJob({
        ...scope,
        status: 'completed',
        finishedAt: pastWindow,
        createdAt: veryOld,
        parentJobId: parentWithRunningChild,
      })

      // Parent/child case 2: old terminal parent with a YOUNG terminal child -> both kept.
      const parentWithYoungChild = await insertProgressJob({
        ...scope,
        status: 'completed',
        finishedAt: pastWindow,
        createdAt: veryOld,
      })
      const youngChild = await insertProgressJob({
        ...scope,
        status: 'completed',
        finishedAt: insideWindow,
        createdAt: veryOld,
        parentJobId: parentWithYoungChild,
      })

      // Parent/child case 3: 3-level hierarchy (grandparent -> parent -> child), all old & terminal.
      // All three must drain bottom-up within a single prune run.
      const oldGrandparent = await insertProgressJob({
        ...scope,
        status: 'completed',
        finishedAt: pastWindow,
        createdAt: veryOld,
      })
      const oldMidParent = await insertProgressJob({
        ...scope,
        status: 'failed',
        finishedAt: pastWindow,
        createdAt: veryOld,
        parentJobId: oldGrandparent,
      })
      await insertProgressJob({
        ...scope,
        status: 'cancelled',
        finishedAt: pastWindow,
        createdAt: veryOld,
        parentJobId: oldMidParent,
      })

      return {
        prunedIds: [oldCompleted, oldFailed, oldCancelled, oldGrandparent, oldMidParent],
        keptIds: [
          youngCompleted,
          youngFailed,
          youngCancelled,
          nullFinishedTerminal,
          activePending,
          activeRunning,
          parentWithRunningChild,
          runningChild,
          parentWithYoungChild,
          youngChild,
        ],
        activeRootIds: [activePending, activeRunning],
        parentWithRunningChild,
        runningChild,
      }
    }

    const a = await seedTenant(tenantA)
    const b = await seedTenant(tenantB)
    const ctx = makeContext()
    const totalSeeded = await readAllJobIds()

    // Cross-module payload isolation: another module's job must touch nothing.
    await progressRetentionHandle(makeJob({ module: 'webhooks' }), ctx)
    expect(await readAllJobIds()).toEqual(totalSeeded)

    // Run progress retention pruner.
    await progressRetentionHandle(makeJob({ module: PROGRESS_MODULE_ID }), ctx)

    const expectedKeptAfterRun1 = [...a.keptIds, ...b.keptIds].sort()
    expect(await readAllJobIds()).toEqual(expectedKeptAfterRun1)

    // Active progress readback via progressService remains intact in both tenants.
    const eventBus = { emit: jest.fn(async () => undefined) }
    const progressService = createProgressService(fork(), eventBus)

    const activeA = await progressService.getActiveJobs(tenantA)
    const activeB = await progressService.getActiveJobs(tenantB)
    expect(activeA.map((job) => job.id).sort()).toEqual([...a.activeRootIds].sort())
    expect(activeB.map((job) => job.id).sort()).toEqual([...b.activeRootIds].sort())
    expect(await progressService.getJob(a.runningChild, tenantA)).not.toBeNull()
    expect(await progressService.getJob(a.parentWithRunningChild, tenantA)).not.toBeNull()
    expect(await progressService.getJob(a.prunedIds[0], tenantA)).toBeNull()

    // Idempotency: a second run with scheduler envelope fields changes nothing.
    await progressRetentionHandle(
      makeJob({
        module: PROGRESS_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: `sched-progress-${randomUUID()}`,
      }),
      ctx,
    )
    expect(await readAllJobIds()).toEqual(expectedKeptAfterRun1)

    // Once Tenant A's running child finishes and ages past the window, next run removes
    // that child AND its now-childless parent in the same pass while leaving Tenant B's intact.
    await fork().execute(
      `update progress_jobs
          set status = 'completed', finished_at = ?, updated_at = ?
        where id = ?`,
      [pastWindow, pastWindow, a.runningChild],
    )
    await progressRetentionHandle(makeJob({ module: PROGRESS_MODULE_ID }), ctx)

    const expectedKeptAfterRun2 = expectedKeptAfterRun1.filter(
      (id) => id !== a.runningChild && id !== a.parentWithRunningChild,
    )
    expect(await readAllJobIds()).toEqual(expectedKeptAfterRun2)
    expect(await progressService.getJob(b.parentWithRunningChild, tenantB)).not.toBeNull()
    expect(await progressService.getJob(b.runningChild, tenantB)).not.toBeNull()
  })

  it('disables pruning across both tenants when OM_PROGRESS_PROGRESS_JOBS_RETENTION_DAYS=0', async () => {
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }
    const veryOld = new Date(Date.now() - 180 * DAY_MS)

    const parentA = await insertProgressJob({
      ...tenantA,
      status: 'completed',
      finishedAt: veryOld,
      createdAt: veryOld,
    })
    const childA = await insertProgressJob({
      ...tenantA,
      status: 'failed',
      finishedAt: veryOld,
      createdAt: veryOld,
      parentJobId: parentA,
    })
    const standaloneB = await insertProgressJob({
      ...tenantB,
      status: 'cancelled',
      finishedAt: veryOld,
      createdAt: veryOld,
    })

    process.env[PROGRESS_JOBS_RETENTION_ENV_VAR] = '0'
    const result = await handleProgressRetentionPruneJob(
      makeJob({ module: PROGRESS_MODULE_ID }),
      makeContext(),
      { continuationQueue: null, logReport: false },
    )

    expect(result?.totalAffected).toBe(0)
    expect(result?.results[0]?.disabled).toBe(true)
    expect(await readAllJobIds()).toEqual([parentA, childA, standaloneB].sort())
  })

  it('drains bounded batches across coalesced continuation payloads including parent-child chains', async () => {
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }
    const oldAt = new Date(Date.now() - 120 * DAY_MS)
    const freshAt = new Date(Date.now() - 5 * DAY_MS)

    for (let i = 0; i < 3; i += 1) {
      await insertProgressJob({ ...tenantA, status: 'completed', finishedAt: oldAt, createdAt: oldAt })
    }
    const parentB = await insertProgressJob({
      ...tenantB,
      status: 'completed',
      finishedAt: oldAt,
      createdAt: oldAt,
    })
    await insertProgressJob({
      ...tenantB,
      status: 'failed',
      finishedAt: oldAt,
      createdAt: oldAt,
      parentJobId: parentB,
    })

    const keptActive = await insertProgressJob({
      ...tenantA,
      status: 'running',
      finishedAt: null,
      createdAt: oldAt,
    })
    const keptYoung = await insertProgressJob({
      ...tenantB,
      status: 'completed',
      finishedAt: freshAt,
      createdAt: oldAt,
    })

    const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const continuationQueue = {
      enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
        queued.push({ payload, options })
      },
    }

    const ctx = makeContext()
    const first = await handleProgressRetentionPruneJob(
      makeJob({ module: PROGRESS_MODULE_ID }),
      ctx,
      { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
    )

    expect(first?.hasMore).toBe(true)
    expect(first?.continuationQueued).toBe(true)
    expect(queued).toEqual([
      {
        payload: { module: PROGRESS_MODULE_ID },
        options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${PROGRESS_MODULE_ID}` } },
      },
    ])

    let rounds = 0
    while (queued.length > 0 && rounds < 10) {
      const next = queued.shift()!
      rounds += 1
      await handleProgressRetentionPruneJob(
        makeJob(next.payload),
        ctx,
        { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
      )
    }

    expect(queued).toHaveLength(0)
    expect(await readAllJobIds()).toEqual([keptActive, keptYoung].sort())
  })

  it('applies and rolls back concurrent non-transactional partial index migration cleanly', async () => {
    const migration = Object.create(
      Migration20261214233000_progress_retention_indexes.prototype,
    ) as Migration20261214233000_progress_retention_indexes
    expect(migration.isTransactional()).toBe(false)

    const upSql = collectMigrationSql(Migration20261214233000_progress_retention_indexes, 'up')
    const downSql = collectMigrationSql(Migration20261214233000_progress_retention_indexes, 'down')
    const expectedIndexes = PROGRESS_RETENTION_INDEXES.map((entry) => entry.name)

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

    // Roll back with down(), verify index is removed, then restore with up().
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

  it('registers the system schedule idempotently from progress setup without re-enabling disabled schedules', async () => {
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

    await progressSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    const scheduleId = stableScheduleUuid(PROGRESS_RETENTION_SCHEDULE_KEY)
    expect(schedules.get(scheduleId)).toMatchObject({
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: PROGRESS_MODULE_ID },
      sourceModule: PROGRESS_MODULE_ID,
      isEnabled: true,
    })

    schedules.get(scheduleId)!.isEnabled = false

    await progressSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
  })
})
