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
import type { ProgressJobStatus } from '../data/entities'
import type { ProgressService } from '../lib/progressService'
import {
  DEFAULT_PROGRESS_JOBS_RETENTION_DAYS,
  PROGRESS_JOBS_RETENTION_ENV_VAR,
  PROGRESS_MODULE_ID,
  PROGRESS_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'

export const integrationMeta = {
  dependsOnModules: ['progress'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const JOBS_WINDOW_MS = DEFAULT_PROGRESS_JOBS_RETENTION_DAYS * DAY_MS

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
}

function getEm(container: Awaited<ReturnType<typeof createRequestContainer>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

function createTenantFixture(): TenantFixture {
  return {
    tenantId: randomUUID(),
    organizationId: randomUUID(),
  }
}

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  fixtures: TenantFixture[],
): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const placeholders = tenantIds.map(() => '?').join(', ')
  const em = getEm(container)
  await em.execute(`delete from progress_jobs where tenant_id in (${placeholders})`, tenantIds)
}

async function insertProgressJob(
  em: EntityManager,
  input: {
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
  },
): Promise<string> {
  const id = randomUUID()
  const createdAt = input.createdAt ?? input.finishedAt ?? new Date()
  const updatedAt = input.updatedAt ?? input.finishedAt ?? createdAt
  await em.execute(
    `insert into progress_jobs
      (id, job_type, name, status, progress_percent, processed_count, cancellable,
       started_at, heartbeat_at, finished_at, parent_job_id,
       tenant_id, organization_id, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, false, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.jobType ?? 'fixture.progress.retention',
      input.name ?? `tc-progress-ret-${input.status}-${id.slice(0, 8)}`,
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

async function readScopedIds(em: EntityManager, tenantIds: string[]): Promise<string[]> {
  const placeholders = tenantIds.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ id: string }>>(
    `select id from progress_jobs where tenant_id in (${placeholders}) order by id asc`,
    tenantIds,
  )
  return rows.map((row) => row.id)
}

function makeWorkerJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-progress-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-progress-ret-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-PROGRESS-RET-001: Operational retention pruning for progress_jobs', () => {
  test('prunes old terminal jobs across two tenants, preserves active/young/parent-with-child rows, drains unblocked parents, keeps active readback working, and is idempotent', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const pastWindow = new Date(now - JOBS_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - JOBS_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 180 * DAY_MS)
    const recentUpdated = new Date(now - HOUR_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = createTenantFixture()
      const tenantB = createTenantFixture()
      fixtures.push(tenantA, tenantB)

      const seedForTenant = async (fixture: TenantFixture) => {
        const oldCompleted = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'completed',
          finishedAt: pastWindow,
          createdAt: veryOld,
          updatedAt: recentUpdated,
        })
        const oldFailed = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'failed',
          finishedAt: pastWindow,
          createdAt: veryOld,
          updatedAt: recentUpdated,
        })
        const oldCancelled = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'cancelled',
          finishedAt: pastWindow,
          createdAt: veryOld,
          updatedAt: recentUpdated,
        })

        const youngCompleted = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'completed',
          finishedAt: insideWindow,
          createdAt: veryOld,
        })
        const youngFailed = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'failed',
          finishedAt: insideWindow,
          createdAt: veryOld,
        })
        const youngCancelled = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'cancelled',
          finishedAt: insideWindow,
          createdAt: veryOld,
        })
        const nullFinishedTerminal = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'failed',
          finishedAt: null,
          createdAt: veryOld,
          updatedAt: veryOld,
        })

        const activePending = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'pending',
          finishedAt: null,
          createdAt: veryOld,
          updatedAt: veryOld,
        })
        const activeRunning = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'running',
          finishedAt: null,
          createdAt: veryOld,
          updatedAt: veryOld,
          heartbeatAt: new Date(now),
        })

        const parentWithRunningChild = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'completed',
          finishedAt: pastWindow,
          createdAt: veryOld,
        })
        const runningChild = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'running',
          finishedAt: null,
          createdAt: veryOld,
          updatedAt: veryOld,
          parentJobId: parentWithRunningChild,
          heartbeatAt: new Date(now),
        })
        await insertProgressJob(seedEm, {
          ...fixture,
          status: 'completed',
          finishedAt: pastWindow,
          createdAt: veryOld,
          parentJobId: parentWithRunningChild,
        })

        const parentWithYoungChild = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'completed',
          finishedAt: pastWindow,
          createdAt: veryOld,
        })
        const youngChild = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'completed',
          finishedAt: insideWindow,
          createdAt: veryOld,
          parentJobId: parentWithYoungChild,
        })

        const oldGrandparent = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'completed',
          finishedAt: pastWindow,
          createdAt: veryOld,
        })
        const oldMidParent = await insertProgressJob(seedEm, {
          ...fixture,
          status: 'failed',
          finishedAt: pastWindow,
          createdAt: veryOld,
          parentJobId: oldGrandparent,
        })
        await insertProgressJob(seedEm, {
          ...fixture,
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

      const seededA = await seedForTenant(tenantA)
      const seededB = await seedForTenant(tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]
      const initialIds = await readScopedIds(getEm(container), tenantIds)

      const progressWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/progress/workers/retention-prune',
      )

      await withEnvVars({ [PROGRESS_JOBS_RETENTION_ENV_VAR]: undefined }, async () => {
        const ctx = makeWorkerContext(container)

        // Cross-module payload isolation: non-progress module payload must be a no-op.
        await progressWorker.default(makeWorkerJob({ module: 'webhooks' }), ctx)
        expect(await readScopedIds(getEm(container), tenantIds)).toEqual(initialIds)

        // Run progress retention pruner.
        await progressWorker.default(makeWorkerJob({ module: PROGRESS_MODULE_ID }), ctx)

        const expectedAfterRun1 = [...seededA.keptIds, ...seededB.keptIds].sort()
        expect(await readScopedIds(getEm(container), tenantIds)).toEqual(expectedAfterRun1)

        // Active progress readback via progressService remains intact for both tenants.
        const progressService = container.resolve<ProgressService>('progressService')
        const activeA = await progressService.getActiveJobs(tenantA)
        const activeB = await progressService.getActiveJobs(tenantB)
        expect(activeA.map((job) => job.id).sort()).toEqual([...seededA.activeRootIds].sort())
        expect(activeB.map((job) => job.id).sort()).toEqual([...seededB.activeRootIds].sort())
        expect(await progressService.getJob(seededA.runningChild, tenantA)).not.toBeNull()
        expect(await progressService.getJob(seededA.parentWithRunningChild, tenantA)).not.toBeNull()
        expect(await progressService.getJob(seededA.prunedIds[0], tenantA)).toBeNull()

        // Second run (with scheduler envelope fields) changes nothing.
        await progressWorker.default(
          makeWorkerJob({
            module: PROGRESS_MODULE_ID,
            tenantId: null,
            organizationId: null,
            _idempotencyKey: `sched-progress-${randomUUID()}`,
          }),
          ctx,
        )
        expect(await readScopedIds(getEm(container), tenantIds)).toEqual(expectedAfterRun1)

        // Once Tenant A's running child finishes and ages past the window, next run removes
        // both the child and its parent while leaving Tenant B's active child & parent intact.
        await getEm(container).execute(
          `update progress_jobs
              set status = 'completed', finished_at = ?, updated_at = ?
            where id = ?`,
          [pastWindow, pastWindow, seededA.runningChild],
        )
        await progressWorker.default(makeWorkerJob({ module: PROGRESS_MODULE_ID }), ctx)

        const expectedAfterRun2 = expectedAfterRun1.filter(
          (id) => id !== seededA.runningChild && id !== seededA.parentWithRunningChild,
        )
        expect(await readScopedIds(getEm(container), tenantIds)).toEqual(expectedAfterRun2)
        expect(await progressService.getJob(seededB.parentWithRunningChild, tenantB)).not.toBeNull()
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('setting OM_PROGRESS_PROGRESS_JOBS_RETENTION_DAYS=0 disables pruning across both tenants', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const veryOld = new Date(Date.now() - 180 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = createTenantFixture()
      const tenantB = createTenantFixture()
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      const parentA = await insertProgressJob(seedEm, {
        ...tenantA,
        status: 'completed',
        finishedAt: veryOld,
        createdAt: veryOld,
      })
      const childA = await insertProgressJob(seedEm, {
        ...tenantA,
        status: 'failed',
        finishedAt: veryOld,
        createdAt: veryOld,
        parentJobId: parentA,
      })
      const standaloneB = await insertProgressJob(seedEm, {
        ...tenantB,
        status: 'cancelled',
        finishedAt: veryOld,
        createdAt: veryOld,
      })

      const progressWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/progress/workers/retention-prune',
      )

      await withEnvVars({ [PROGRESS_JOBS_RETENTION_ENV_VAR]: '0' }, async () => {
        const ctx = makeWorkerContext(container)
        await progressWorker.default(makeWorkerJob({ module: PROGRESS_MODULE_ID }), ctx)
        expect(await readScopedIds(getEm(container), tenantIds)).toEqual(
          [parentA, childA, standaloneB].sort(),
        )
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('bounded batching drains across coalesced continuation payloads', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const oldAt = new Date(Date.now() - 120 * DAY_MS)
    const freshAt = new Date(Date.now() - 5 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = createTenantFixture()
      const tenantB = createTenantFixture()
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      for (let i = 0; i < 3; i += 1) {
        await insertProgressJob(seedEm, { ...tenantA, status: 'completed', finishedAt: oldAt, createdAt: oldAt })
      }
      const parentB = await insertProgressJob(seedEm, {
        ...tenantB,
        status: 'completed',
        finishedAt: oldAt,
        createdAt: oldAt,
      })
      await insertProgressJob(seedEm, {
        ...tenantB,
        status: 'failed',
        finishedAt: oldAt,
        createdAt: oldAt,
        parentJobId: parentB,
      })

      const keptActive = await insertProgressJob(seedEm, {
        ...tenantA,
        status: 'running',
        finishedAt: null,
        createdAt: oldAt,
      })
      const keptYoung = await insertProgressJob(seedEm, {
        ...tenantB,
        status: 'completed',
        finishedAt: freshAt,
        createdAt: oldAt,
      })

      const progressWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/progress/workers/retention-prune',
      )

      await withEnvVars({ [PROGRESS_JOBS_RETENTION_ENV_VAR]: '90' }, async () => {
        const ctx = makeWorkerContext(container)
        const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
        const continuationQueue = {
          enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
            queued.push({ payload, options })
          },
        }

        const first = await progressWorker.handleProgressRetentionPruneJob(
          makeWorkerJob({ module: PROGRESS_MODULE_ID }),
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
          await progressWorker.handleProgressRetentionPruneJob(
            makeWorkerJob(next.payload),
            ctx,
            { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
          )
        }

        expect(queued).toHaveLength(0)
        expect(await readScopedIds(getEm(container), tenantIds)).toEqual([keptActive, keptYoung].sort())
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('schedule registration preserves operator-disabled state across repeated seedDefaults calls', async ({ appRuntime }) => {
    const container = await appRuntime()
    const progressSetupMod = await importFromAppRuntime<typeof import('../setup')>(
      '@open-mercato/core/modules/progress/setup',
    )

    if (!container.hasRegistration('schedulerService')) {
      test.skip(true, 'schedulerService is not registered in this runtime')
      return
    }

    const scheduleId = stableScheduleUuid(PROGRESS_RETENTION_SCHEDULE_KEY)
    const em = getEm(container)
    const before = await em.execute<Array<{ id: string; is_enabled: boolean }>>(
      'select id, is_enabled from scheduled_jobs where id = ?',
      [scheduleId],
    )
    const existedBefore = before.length > 0
    const wasEnabledBefore = before[0]?.is_enabled ?? true

    try {
      await progressSetupMod.setup.seedDefaults?.({
        container,
        em: getEm(container),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      } as never)

      const afterFirst = await getEm(container).execute<Array<{ id: string; is_enabled: boolean; target_queue: string }>>(
        'select id, is_enabled, target_queue from scheduled_jobs where id = ?',
        [scheduleId],
      )
      expect(afterFirst).toHaveLength(1)
      expect(afterFirst[0]?.target_queue).toBe(RETENTION_PRUNE_QUEUE)

      await getEm(container).execute('update scheduled_jobs set is_enabled = false where id = ?', [scheduleId])

      await progressSetupMod.setup.seedDefaults?.({
        container,
        em: getEm(container),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      } as never)

      const afterSecond = await getEm(container).execute<Array<{ is_enabled: boolean }>>(
        'select is_enabled from scheduled_jobs where id = ?',
        [scheduleId],
      )
      expect(afterSecond[0]?.is_enabled).toBe(false)
    } finally {
      if (existedBefore) {
        await getEm(container).execute('update scheduled_jobs set is_enabled = ? where id = ?', [
          wasEnabledBefore,
          scheduleId,
        ])
      } else {
        await getEm(container).execute('delete from scheduled_jobs where id = ?', [scheduleId])
      }
    }
  })
})
