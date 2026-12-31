import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import {
  RETENTION_PRUNE_QUEUE,
  retentionTenantSettingsLockKey,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  ACTION_LOGS_RETENTION_ENV_VAR,
  ACTION_LOGS_TENANT_CONFIG_NAME,
  AUDIT_LOGS_MODULE_ID,
  AUDIT_LOGS_RETENTION_SCHEDULE_KEY,
  DEFAULT_ACTION_LOGS_RETENTION_DAYS,
} from '../lib/retentionConfig'

export const integrationMeta = {
  dependsOnModules: ['audit_logs', 'configs'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const ACTION_LOG_WINDOW_MS = DEFAULT_ACTION_LOGS_RETENTION_DAYS * DAY_MS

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

function getEm(container: Awaited<ReturnType<typeof createRequestContainer>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

function makeWorkerJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-audit-logs-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-audit-logs-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
    hasRegistration: (name: string) =>
      typeof container.hasRegistration === 'function' ? container.hasRegistration(name) : false,
  }
}

type FixtureTracker = {
  actionLogIds: string[]
  configTenantIds: string[]
}

function createFixtureTracker(): FixtureTracker {
  return {
    actionLogIds: [],
    configTenantIds: [],
  }
}

async function cleanupFixtureTracker(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  tracker: FixtureTracker,
): Promise<void> {
  const em = getEm(container)
  if (tracker.actionLogIds.length > 0) {
    const ph = tracker.actionLogIds.map(() => '?').join(', ')
    await em.execute(`delete from action_logs where id in (${ph})`, tracker.actionLogIds)
  }
  if (tracker.configTenantIds.length > 0) {
    const ph = tracker.configTenantIds.map(() => '?').join(', ')
    await em
      .execute(
        `delete from module_configs where tenant_id in (${ph}) and module_id = ?`,
        [...tracker.configTenantIds, AUDIT_LOGS_MODULE_ID],
      )
      .catch(() => undefined)
  }
}

async function insertActionLog(
  em: EntityManager,
  tracker: FixtureTracker,
  input: {
    tenantId: string | null
    organizationId: string | null
    commandId: string
    createdAt: Date
    executionState?: 'done' | 'undoing' | 'undone' | 'failed' | 'redoing' | 'redone'
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into action_logs
      (id, tenant_id, organization_id, command_id, action_label, execution_state, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.tenantId,
      input.organizationId,
      input.commandId,
      `Fixture ${input.commandId}`,
      input.executionState ?? 'done',
      input.createdAt,
      input.createdAt,
    ],
  )
  tracker.actionLogIds.push(id)
  return id
}

async function setTenantRetentionConfig(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  tracker: FixtureTracker,
  tenantId: string,
  value: number | null,
): Promise<void> {
  tracker.configTenantIds.push(tenantId)
  if (typeof container.hasRegistration === 'function' && container.hasRegistration('moduleConfigService')) {
    const configService = container.resolve<{
      setValue: (
        moduleId: string,
        name: string,
        value: unknown,
        options?: { tenantId?: string | null },
      ) => Promise<unknown>
    }>('moduleConfigService')
    await configService.setValue(AUDIT_LOGS_MODULE_ID, ACTION_LOGS_TENANT_CONFIG_NAME, value, {
      tenantId,
    })
    return
  }
  const em = getEm(container)
  await em.execute(
    `insert into module_configs (id, module_id, name, value_json, tenant_id, organization_id, created_at, updated_at)
     values (?, ?, ?, ?::jsonb, ?, null, now(), now())`,
    [randomUUID(), AUDIT_LOGS_MODULE_ID, ACTION_LOGS_TENANT_CONFIG_NAME, JSON.stringify(value), tenantId],
  )
}

async function readExistingIds(em: EntityManager, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return []
  const ph = ids.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ id: string }>>(
    `select id from action_logs where id in (${ph}) order by id asc`,
    ids,
  )
  return rows.map((row) => row.id)
}

test.describe('TC-AUDIT-LOGS-RET-001: operational audit_logs.action_logs retention pruner', () => {
  test('prunes expired ordinary rows for inheriting tenants and tenant-less rows, preserves young/undoing/DSR rows and overridden tenants, and is idempotent', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const tracker = createFixtureTracker()
    const now = Date.now()
    const pastWindow = new Date(now - ACTION_LOG_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - ACTION_LOG_WINDOW_MS + HOUR_MS)

    const tenantInheritNoRow = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantInheritNullRow = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantOptOff = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantCustomOverride = { tenantId: randomUUID(), organizationId: randomUUID() }

    try {
      const seedEm = getEm(container)

      await setTenantRetentionConfig(container, tracker, tenantInheritNullRow.tenantId, null)
      await setTenantRetentionConfig(container, tracker, tenantOptOff.tenantId, 0)
      await setTenantRetentionConfig(container, tracker, tenantCustomOverride.tenantId, 180)

      // Should be pruned: old ordinary rows for inheriting tenants and tenantless rows
      const oldInheritNoRow = await insertActionLog(seedEm, tracker, {
        ...tenantInheritNoRow,
        commandId: 'customers.people.update',
        createdAt: pastWindow,
      })
      const oldInheritNullRow = await insertActionLog(seedEm, tracker, {
        ...tenantInheritNullRow,
        commandId: 'customers.people.update',
        createdAt: pastWindow,
      })
      const oldTenantless = await insertActionLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        commandId: 'system.maintenance.run',
        createdAt: pastWindow,
      })

      // Should survive: young rows, in-flight undo/redo, DSR/privacy evidence, and overridden tenants
      const youngInheritNoRow = await insertActionLog(seedEm, tracker, {
        ...tenantInheritNoRow,
        commandId: 'customers.people.update',
        createdAt: insideWindow,
      })
      const youngInheritNullRow = await insertActionLog(seedEm, tracker, {
        ...tenantInheritNullRow,
        commandId: 'customers.people.update',
        createdAt: insideWindow,
      })
      const youngTenantless = await insertActionLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        commandId: 'system.maintenance.run',
        createdAt: insideWindow,
      })
      const oldUndoing = await insertActionLog(seedEm, tracker, {
        ...tenantInheritNoRow,
        commandId: 'customers.people.update',
        executionState: 'undoing',
        createdAt: pastWindow,
      })
      const oldRedoing = await insertActionLog(seedEm, tracker, {
        ...tenantInheritNoRow,
        commandId: 'customers.people.update',
        executionState: 'redoing',
        createdAt: pastWindow,
      })
      const oldTenantlessUndoing = await insertActionLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        commandId: 'system.maintenance.run',
        executionState: 'undoing',
        createdAt: pastWindow,
      })
      const oldPrivacyEvidence = await insertActionLog(seedEm, tracker, {
        ...tenantInheritNoRow,
        commandId: 'privacy.requests.close',
        createdAt: pastWindow,
      })
      const oldDataExitExport = await insertActionLog(seedEm, tracker, {
        ...tenantInheritNoRow,
        commandId: 'data_exit.subject.export',
        createdAt: pastWindow,
      })
      const oldDataExitErasure = await insertActionLog(seedEm, tracker, {
        ...tenantInheritNoRow,
        commandId: 'data_exit.subject_erasure.completed',
        createdAt: pastWindow,
      })
      const oldTenantlessPrivacy = await insertActionLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        commandId: 'privacy.retention.run',
        createdAt: pastWindow,
      })
      const oldOptOffTenant = await insertActionLog(seedEm, tracker, {
        ...tenantOptOff,
        commandId: 'customers.people.update',
        createdAt: pastWindow,
      })
      const oldCustomTenant = await insertActionLog(seedEm, tracker, {
        ...tenantCustomOverride,
        commandId: 'customers.people.update',
        createdAt: pastWindow,
      })

      const auditLogsWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/audit_logs/workers/retention-prune',
      )

      await withEnvVars({ [ACTION_LOGS_RETENTION_ENV_VAR]: undefined }, async () => {
        const ctx = makeWorkerContext(container)

        // Cross-module payload isolation
        await auditLogsWorker.default(makeWorkerJob({ module: 'webhooks' }), ctx)
        expect(await readExistingIds(getEm(container), tracker.actionLogIds)).toHaveLength(
          tracker.actionLogIds.length,
        )

        // Run audit_logs retention pruner
        await auditLogsWorker.default(makeWorkerJob({ module: AUDIT_LOGS_MODULE_ID }), ctx)

        const expectedSurvivors = [
          youngInheritNoRow,
          youngInheritNullRow,
          youngTenantless,
          oldUndoing,
          oldRedoing,
          oldTenantlessUndoing,
          oldPrivacyEvidence,
          oldDataExitExport,
          oldDataExitErasure,
          oldTenantlessPrivacy,
          oldOptOffTenant,
          oldCustomTenant,
        ].sort()

        expect(await readExistingIds(getEm(container), tracker.actionLogIds)).toEqual(expectedSurvivors)
        expect(
          await readExistingIds(getEm(container), [oldInheritNoRow, oldInheritNullRow, oldTenantless]),
        ).toEqual([])

        // Second run with scheduler envelope fields is idempotent
        await auditLogsWorker.default(
          makeWorkerJob({
            module: AUDIT_LOGS_MODULE_ID,
            tenantId: null,
            organizationId: null,
            _idempotencyKey: `sched-audit-logs-${randomUUID()}`,
          }),
          ctx,
        )
        expect(await readExistingIds(getEm(container), tracker.actionLogIds)).toEqual(expectedSurvivors)
      })
    } finally {
      await cleanupFixtureTracker(container, tracker)
    }
  })

  test('setting OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS=0 disables pruning across both tenants and tenant-less rows', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const tracker = createFixtureTracker()
    const veryOld = new Date(Date.now() - 500 * DAY_MS)
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }

    try {
      const seedEm = getEm(container)
      const seededIds = [
        await insertActionLog(seedEm, tracker, {
          ...tenantA,
          commandId: 'customers.people.update',
          createdAt: veryOld,
        }),
        await insertActionLog(seedEm, tracker, {
          tenantId: null,
          organizationId: null,
          commandId: 'system.maintenance.run',
          createdAt: veryOld,
        }),
      ].sort()

      const auditLogsWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/audit_logs/workers/retention-prune',
      )

      await withEnvVars({ [ACTION_LOGS_RETENTION_ENV_VAR]: '0' }, async () => {
        const ctx = makeWorkerContext(container)
        await auditLogsWorker.default(makeWorkerJob({ module: AUDIT_LOGS_MODULE_ID }), ctx)
        expect(await readExistingIds(getEm(container), tracker.actionLogIds)).toEqual(seededIds)
      })
    } finally {
      await cleanupFixtureTracker(container, tracker)
    }
  })

  test('bounded batching drains across coalesced continuation payloads and supports OSS positive windows below 90 days', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const tracker = createFixtureTracker()
    const oldAt = new Date(Date.now() - 45 * DAY_MS)
    const freshAt = new Date(Date.now() - 5 * DAY_MS)
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }

    try {
      const seedEm = getEm(container)

      await insertActionLog(seedEm, tracker, { ...tenantA, commandId: 'customers.people.update', createdAt: oldAt })
      await insertActionLog(seedEm, tracker, { ...tenantA, commandId: 'customers.people.update', createdAt: oldAt })
      await insertActionLog(seedEm, tracker, { ...tenantB, commandId: 'customers.people.update', createdAt: oldAt })
      await insertActionLog(seedEm, tracker, { ...tenantB, commandId: 'customers.people.update', createdAt: oldAt })
      await insertActionLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        commandId: 'system.maintenance.run',
        createdAt: oldAt,
      })

      const keptFreshA = await insertActionLog(seedEm, tracker, {
        ...tenantA,
        commandId: 'customers.people.update',
        createdAt: freshAt,
      })
      const keptFreshTenantless = await insertActionLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        commandId: 'system.maintenance.run',
        createdAt: freshAt,
      })

      const auditLogsWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/audit_logs/workers/retention-prune',
      )

      await withEnvVars({ [ACTION_LOGS_RETENTION_ENV_VAR]: '30' }, async () => {
        const ctx = makeWorkerContext(container)
        const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
        const continuationQueue = {
          enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
            queued.push({ payload, options })
          },
        }

        const first = await auditLogsWorker.handleAuditLogsRetentionPruneJob(
          makeWorkerJob({ module: AUDIT_LOGS_MODULE_ID }),
          ctx,
          { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
        )
        expect(first?.hasMore).toBe(true)
        expect(first?.continuationQueued).toBe(true)
        expect(queued).toEqual([
          {
            payload: {
              module: AUDIT_LOGS_MODULE_ID,
              cursor: expect.objectContaining({ phase: expect.stringMatching(/^(tenants|tenantless)$/) }),
            },
            options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${AUDIT_LOGS_MODULE_ID}` } },
          },
        ])

        let rounds = 1
        while (queued.length > 0 && rounds < 25) {
          const next = queued.shift()!
          rounds += 1
          await auditLogsWorker.handleAuditLogsRetentionPruneJob(
            makeWorkerJob(next.payload),
            ctx,
            { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
          )
        }

        expect(queued).toHaveLength(0)
        expect(await readExistingIds(getEm(container), tracker.actionLogIds)).toEqual(
          [keptFreshA, keptFreshTenantless].sort(),
        )
      })
    } finally {
      await cleanupFixtureTracker(container, tracker)
    }
  })

  test('setup.seedDefaults registers system schedule for audit_logs and preserves administrator disabled state', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    test.skip(
      typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService'),
      'schedulerService is not registered in this app runtime',
    )

    const scheduleId = stableScheduleUuid(AUDIT_LOGS_RETENTION_SCHEDULE_KEY)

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
      const auditLogsSetup = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/audit_logs/setup',
      )

      await auditLogsSetup.setup.seedDefaults?.({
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
        target_payload: { module: AUDIT_LOGS_MODULE_ID },
        source_module: AUDIT_LOGS_MODULE_ID,
      })

      // Simulate administrator disabling the schedule
      await getEm(container).execute('update scheduled_jobs set is_enabled = false where id = ?', [scheduleId])

      await auditLogsSetup.setup.seedDefaults?.({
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
        await cleanupEm.execute('update scheduled_jobs set is_enabled = ? where id = ?', [
          previous.is_enabled,
          scheduleId,
        ])
      } else {
        await cleanupEm.execute('delete from scheduled_jobs where id = ?', [scheduleId])
      }
    }
  })

  test('fences policy reads against an opt-out saved after the first batch and concurrent settings writes on PostgreSQL', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const tracker = createFixtureTracker()
    const oldAt = new Date(Date.now() - 45 * DAY_MS)

    const tenantAfterFirstBatch = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantConcurrentRace = { tenantId: randomUUID(), organizationId: randomUUID() }

    try {
      const seedEm = getEm(container)
      const batchTenantIds = [
        await insertActionLog(seedEm, tracker, { ...tenantAfterFirstBatch, commandId: 'customers.people.update', createdAt: new Date(oldAt.getTime() - 4_000) }),
        await insertActionLog(seedEm, tracker, { ...tenantAfterFirstBatch, commandId: 'customers.people.update', createdAt: new Date(oldAt.getTime() - 3_000) }),
        await insertActionLog(seedEm, tracker, { ...tenantAfterFirstBatch, commandId: 'customers.people.update', createdAt: new Date(oldAt.getTime() - 2_000) }),
        await insertActionLog(seedEm, tracker, { ...tenantAfterFirstBatch, commandId: 'customers.people.update', createdAt: new Date(oldAt.getTime() - 1_000) }),
      ]

      const retentionLib = await importFromAppRuntime<typeof import('../lib/retention')>(
        '@open-mercato/core/modules/audit_logs/lib/retention',
      )

      // Part 1: Save opt-out (0) right after the first batch commits inside a single multi-batch job.
      const baseEm = getEm(container)
      const originalTransactional = baseEm.transactional.bind(baseEm)
      let optOutSaved = false
      baseEm.transactional = (async <T>(cb: (txEm: EntityManager) => Promise<T>): Promise<T> => {
        const res = await originalTransactional(cb)
        if (!optOutSaved) {
          const remainingNow = await readExistingIds(getEm(container), batchTenantIds)
          if (remainingNow.length === 2) {
            optOutSaved = true
            await setTenantRetentionConfig(container, tracker, tenantAfterFirstBatch.tenantId, 0)
          }
        }
        return res
      }) as typeof baseEm.transactional

      const afterFirstBatchResult = await retentionLib.pruneAuditLogsOperationalData({
        em: baseEm,
        container,
        batchSize: 2,
        env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '30' },
        cursor: {
          phase: 'tenants',
          afterTenantId: null,
          currentTenantId: tenantAfterFirstBatch.tenantId,
        },
        maxBatches: 3,
        logReport: false,
      })

      expect(optOutSaved).toBe(true)
      expect(afterFirstBatchResult.skippedTenants).toBeGreaterThanOrEqual(1)
      expect(await readExistingIds(getEm(container), batchTenantIds)).toHaveLength(2)

      // Part 2: Concurrent settings write holding the tenant advisory lock fences the prune batch
      // so once the opt-out commits, the waiting prune batch deletes zero rows.
      // Seed Part 2 rows after Part 1 completes so Part 1's multi-tenant discovery cannot prune
      // tenantConcurrentRace beforehand when its random UUID sorts after tenantAfterFirstBatch.
      const concurrentTenantIds = [
        await insertActionLog(getEm(container), tracker, { ...tenantConcurrentRace, commandId: 'customers.people.update', createdAt: new Date(oldAt.getTime() - 2_000) }),
        await insertActionLog(getEm(container), tracker, { ...tenantConcurrentRace, commandId: 'customers.people.update', createdAt: new Date(oldAt.getTime() - 1_000) }),
      ]
      const lockEm = getEm(container)
      let lockAcquiredResolve!: () => void
      const lockAcquired = new Promise<void>((resolve) => {
        lockAcquiredResolve = resolve
      })
      let releaseWriterResolve!: () => void
      const releaseWriter = new Promise<void>((resolve) => {
        releaseWriterResolve = resolve
      })

      const writerPromise = lockEm.transactional(async (txEm) => {
        await txEm.execute('select pg_advisory_xact_lock(hashtext(?))', [
          retentionTenantSettingsLockKey(tenantConcurrentRace.tenantId),
        ])
        tracker.configTenantIds.push(tenantConcurrentRace.tenantId)
        await txEm.execute(
          `insert into module_configs (id, module_id, name, value_json, tenant_id, organization_id, created_at, updated_at)
           values (?, ?, ?, ?::jsonb, ?, null, now(), now())`,
          [randomUUID(), AUDIT_LOGS_MODULE_ID, ACTION_LOGS_TENANT_CONFIG_NAME, '0', tenantConcurrentRace.tenantId],
        )
        lockAcquiredResolve()
        await releaseWriter
      })

      await lockAcquired
      const concurrentPrunePromise = retentionLib.pruneAuditLogsOperationalData({
        em: getEm(container),
        container,
        batchSize: 2,
        maxBatches: 1,
        env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '30' },
        cursor: {
          phase: 'tenants',
          afterTenantId: null,
          currentTenantId: tenantConcurrentRace.tenantId,
        },
        logReport: false,
      })

      // Give the prune worker a moment to block on the advisory lock before the writer commits
      await new Promise((resolve) => setTimeout(resolve, 150))
      releaseWriterResolve()
      await writerPromise
      await concurrentPrunePromise

      expect(await readExistingIds(getEm(container), concurrentTenantIds)).toEqual(
        [...concurrentTenantIds].sort(),
      )
    } finally {
      await cleanupFixtureTracker(container, tracker)
    }
  })

  test('resumes after budget exhaustion on skipped tenants to prune a later eligible tenant and paginates unreadable tenantless rows via cursor', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const tracker = createFixtureTracker()
    const oldAt = new Date(Date.now() - 45 * DAY_MS)

    const [tenantSkip1, tenantSkip2, tenantEligible] = [randomUUID(), randomUUID(), randomUUID()].sort()
    const orgId = randomUUID()
    const dek = generateDek()

    try {
      const seedEm = getEm(container)
      await setTenantRetentionConfig(container, tracker, tenantSkip1, 0)
      await setTenantRetentionConfig(container, tracker, tenantSkip2, 0)

      const skippedRow1 = await insertActionLog(seedEm, tracker, {
        tenantId: tenantSkip1,
        organizationId: orgId,
        commandId: 'customers.people.update',
        createdAt: oldAt,
      })
      const skippedRow2 = await insertActionLog(seedEm, tracker, {
        tenantId: tenantSkip2,
        organizationId: orgId,
        commandId: 'customers.people.update',
        createdAt: oldAt,
      })
      const eligibleRow = await insertActionLog(seedEm, tracker, {
        tenantId: tenantEligible,
        organizationId: orgId,
        commandId: 'customers.people.update',
        createdAt: oldAt,
      })

      // Seed 115 unreadable encrypted tenantless rows older than 1 eligible plaintext tenantless row
      // so scanning with maxScanPages: 1 requires cursor resumption across jobs.
      const unreadableBaseMs = Date.now() - 500 * DAY_MS
      const unreadableTenantlessIds: string[] = []
      const encryptedCmd = encryptWithAesGcm('system.maintenance.run', dek).value!
      for (let index = 0; index < 115; index += 1) {
        const id = await insertActionLog(seedEm, tracker, {
          tenantId: null,
          organizationId: null,
          commandId: encryptedCmd,
          createdAt: new Date(unreadableBaseMs + index * 1_000),
        })
        unreadableTenantlessIds.push(id)
      }
      const eligibleTenantlessId = await insertActionLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        commandId: 'system.maintenance.run',
        createdAt: new Date(unreadableBaseMs + 200_000),
      })

      const auditLogsWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/audit_logs/workers/retention-prune',
      )

      const realConfigService = container.resolve<{
        getTenantRecords: (
          tenantId: string,
          keys: readonly { moduleId: string; name: string }[],
          options?: { em?: EntityManager },
        ) => Promise<unknown[]>
      }>('moduleConfigService')

      let tick = 1_000
      const budgetContainer = {
        ...makeWorkerContext(container),
        resolve: <T = unknown>(name: string): T => {
          if (name === 'moduleConfigService') {
            return {
              getTenantRecords: async (
                tenantId: string,
                keys: readonly { moduleId: string; name: string }[],
                options?: { em?: EntityManager },
              ) => {
                if (tenantId === tenantSkip1 || tenantId === tenantSkip2) {
                  tick += 50
                }
                return realConfigService.getTenantRecords(tenantId, keys, options)
              },
            } as T
          }
          return container.resolve<T>(name)
        },
      }

      const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
      const continuationQueue = {
        enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
          queued.push({ payload, options })
        },
      }

      // 1. Expired budget after scanning tenantSkip1 + tenantSkip2 queues a continuation with cursor
      const firstBudgetRun = await auditLogsWorker.handleAuditLogsRetentionPruneJob(
        makeWorkerJob({
          module: AUDIT_LOGS_MODULE_ID,
          cursor: { phase: 'tenants', afterTenantId: null, currentTenantId: tenantSkip1 },
        }),
        budgetContainer,
        {
          batchSize: 10,
          budgetMs: 60,
          clock: () => tick,
          tenantPageSize: 1,
          maxScanPages: 1,
          env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '30' },
          continuationQueue,
          logReport: false,
        },
      )
      expect(firstBudgetRun?.hasMore).toBe(true)
      expect(firstBudgetRun?.continuationQueued).toBe(true)
      expect(queued).toHaveLength(1)
      expect(await readExistingIds(getEm(container), [eligibleRow])).toEqual([eligibleRow])

      // 2. Drain continuations with normal budget; tenantEligible and eligibleTenantlessId are pruned
      // while skipped tenants and unreadable encrypted tenantless rows survive.
      let rounds = 0
      while (queued.length > 0 && rounds < 40) {
        const next = queued.shift()!
        rounds += 1
        await auditLogsWorker.handleAuditLogsRetentionPruneJob(
          makeWorkerJob(next.payload),
          makeWorkerContext(container),
          {
            batchSize: 10,
            maxBatches: 1,
            tenantPageSize: 2,
            maxScanPages: 1,
            env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '30' },
            continuationQueue,
            logReport: false,
          },
        )
      }

      expect(queued).toHaveLength(0)
      expect(await readExistingIds(getEm(container), [skippedRow1, skippedRow2])).toEqual(
        [skippedRow1, skippedRow2].sort(),
      )
      expect(await readExistingIds(getEm(container), [eligibleRow, eligibleTenantlessId])).toEqual([])
      expect(await readExistingIds(getEm(container), unreadableTenantlessIds)).toHaveLength(
        unreadableTenantlessIds.length,
      )
    } finally {
      await cleanupFixtureTracker(container, tracker)
    }
  })
})
