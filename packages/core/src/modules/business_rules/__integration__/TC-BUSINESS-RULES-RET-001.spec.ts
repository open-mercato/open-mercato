import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import type { createRequestContainer as CreateRequestContainerFn } from '@open-mercato/shared/lib/di/container'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import type { ExecutionResult } from '../data/entities'

export const integrationMeta = {
  dependsOnModules: ['business_rules'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000

const test = base.extend<object, { appRuntime: typeof CreateRequestContainerFn }>({
  appRuntime: [
    async ({}, use) => {
      const [{ bootstrapFromAppRoot }, { createRequestContainer }] = await Promise.all([
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
          '@open-mercato/shared/lib/bootstrap/dynamicLoader',
        ),
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
          '@open-mercato/shared/lib/di/container',
        ),
      ])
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
  activeRuleId: string
  activeRuleCode: string
  disabledRuleId: string
  softDeletedRuleId: string
  ruleSetId: string
  memberId: string
  entityType: string
  eventType: string
}

function getEm(container: Awaited<ReturnType<typeof CreateRequestContainerFn>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

async function createTenantFixture(
  em: EntityManager,
  label: string,
  createdAt: Date,
): Promise<TenantFixture> {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const activeRuleId = randomUUID()
  const disabledRuleId = randomUUID()
  const softDeletedRuleId = randomUUID()
  const ruleSetId = randomUUID()
  const memberId = randomUUID()
  const activeRuleCode = `TC_BR_RET_${label.toUpperCase()}_${activeRuleId.slice(0, 6)}`
  const entityType = `tc_br_ret_order_${label}_${activeRuleId.slice(0, 6)}`
  const eventType = 'before_submit'

  const guardCondition = JSON.stringify({
    field: 'amount',
    operator: '>',
    value: 0,
  })

  await em.execute(
    `insert into business_rules
      (id, rule_id, rule_name, description, rule_type, entity_type, event_type,
       condition_expression, enabled, priority, version, tenant_id, organization_id,
       created_at, updated_at, deleted_at)
     values (?, ?, ?, 'Active guard rule', 'GUARD', ?, ?, ?::jsonb, true, 100, 1, ?, ?, ?, ?, null)`,
    [
      activeRuleId,
      activeRuleCode,
      `Active Guard ${label}`,
      entityType,
      eventType,
      guardCondition,
      tenantId,
      organizationId,
      createdAt,
      createdAt,
    ],
  )

  await em.execute(
    `insert into business_rules
      (id, rule_id, rule_name, description, rule_type, entity_type, event_type,
       condition_expression, enabled, priority, version, tenant_id, organization_id,
       created_at, updated_at, deleted_at)
     values (?, ?, ?, 'Disabled validation rule', 'VALIDATION', ?, ?, ?::jsonb, false, 100, 1, ?, ?, ?, ?, null)`,
    [
      disabledRuleId,
      `TC_BR_DIS_${label.toUpperCase()}_${disabledRuleId.slice(0, 6)}`,
      `Disabled Rule ${label}`,
      entityType,
      eventType,
      guardCondition,
      tenantId,
      organizationId,
      createdAt,
      createdAt,
    ],
  )

  await em.execute(
    `insert into business_rules
      (id, rule_id, rule_name, description, rule_type, entity_type, event_type,
       condition_expression, enabled, priority, version, tenant_id, organization_id,
       created_at, updated_at, deleted_at)
     values (?, ?, ?, 'Soft-deleted historical rule', 'ACTION', ?, ?, ?::jsonb, false, 100, 1, ?, ?, ?, ?, ?)`,
    [
      softDeletedRuleId,
      `TC_BR_DEL_${label.toUpperCase()}_${softDeletedRuleId.slice(0, 6)}`,
      `Deleted Rule ${label}`,
      entityType,
      eventType,
      guardCondition,
      tenantId,
      organizationId,
      createdAt,
      createdAt,
      createdAt,
    ],
  )

  await em.execute(
    `insert into rule_sets
      (id, set_id, set_name, description, enabled, tenant_id, organization_id,
       created_at, updated_at, deleted_at)
     values (?, ?, ?, 'Active rule set', true, ?, ?, ?, ?, null)`,
    [
      ruleSetId,
      `TC_BR_SET_${label.toUpperCase()}_${ruleSetId.slice(0, 6)}`,
      `Active Set ${label}`,
      tenantId,
      organizationId,
      createdAt,
      createdAt,
    ],
  )

  await em.execute(
    `insert into rule_set_members
      (id, rule_set_id, rule_id, sequence, enabled, tenant_id, organization_id, created_at)
     values (?, ?, ?, 1, true, ?, ?, ?)`,
    [memberId, ruleSetId, activeRuleId, tenantId, organizationId, createdAt],
  )

  return {
    tenantId,
    organizationId,
    activeRuleId,
    activeRuleCode,
    disabledRuleId,
    softDeletedRuleId,
    ruleSetId,
    memberId,
    entityType,
    eventType,
  }
}

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof CreateRequestContainerFn>>,
  fixtures: TenantFixture[],
): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const placeholders = tenantIds.map(() => '?').join(', ')
  const em = getEm(container)
  await em.execute(`delete from rule_execution_logs where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from rule_set_members where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from rule_sets where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from business_rules where tenant_id in (${placeholders})`, tenantIds)
}

async function insertExecutionLog(
  em: EntityManager,
  input: {
    ruleId: string
    tenantId: string
    organizationId: string | null
    entityType: string
    executionResult: ExecutionResult
    executedAt: Date
  },
): Promise<string> {
  const rows = await em.execute<Array<{ id: string | number }>>(
    `insert into rule_execution_logs
      (rule_id, entity_id, entity_type, execution_result, input_context, output_context,
       error_message, execution_time_ms, executed_at, tenant_id, organization_id, executed_by)
     values (?, ?, ?, ?, '{"fixture":true}'::jsonb, '{"ok":true}'::jsonb, null, 8, ?, ?, ?, 'tc-br-ret')
     returning id`,
    [
      input.ruleId,
      randomUUID(),
      input.entityType,
      input.executionResult,
      input.executedAt,
      input.tenantId,
      input.organizationId,
    ],
  )
  return String(rows[0]!.id)
}

async function readScopedIds(
  em: EntityManager,
  table: 'business_rules' | 'rule_execution_logs' | 'rule_sets' | 'rule_set_members',
  tenantIds: string[],
): Promise<string[]> {
  const placeholders = tenantIds.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ id: string | number }>>(
    `select id from ${table} where tenant_id in (${placeholders}) order by id asc`,
    tenantIds,
  )
  return rows.map((row) => String(row.id)).sort()
}

function makeWorkerJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-br-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof CreateRequestContainerFn>>) {
  return {
    jobId: `tc-br-ret-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-BUSINESS-RULES-RET-001: Business rules operational history retention', () => {
  test('prunes old rule execution logs across two tenants, preserves young logs & rule definitions, is idempotent, and keeps active rules working', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const [retentionMod, ruleEngineMod, businessRulesWorker] = await Promise.all([
      importFromAppRuntime<typeof import('../lib/retention')>(
        '@open-mercato/core/modules/business_rules/lib/retention',
      ),
      importFromAppRuntime<typeof import('../lib/rule-engine')>(
        '@open-mercato/core/modules/business_rules/lib/rule-engine',
      ),
      importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/business_rules/workers/retention-prune',
      ),
    ])
    const {
      BUSINESS_RULES_MODULE_ID,
      DEFAULT_RULE_EXECUTION_LOGS_RETENTION_DAYS,
      RULE_EXECUTION_LOGS_RETENTION_ENV_VAR,
    } = retentionMod
    const { executeRuleByRuleId, executeRules } = ruleEngineMod
    const LOGS_WINDOW_MS = DEFAULT_RULE_EXECUTION_LOGS_RETENTION_DAYS * DAY_MS
    const fixtures: TenantFixture[] = []

    try {
      const now = Date.now()
      const veryOld = new Date(now - 90 * DAY_MS)
      const pastWindow = new Date(now - LOGS_WINDOW_MS - HOUR_MS)
      const insideWindow = new Date(now - LOGS_WINDOW_MS + HOUR_MS)

      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'a', veryOld)
      const tenantB = await createTenantFixture(seedEm, 'b', veryOld)
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      const seedLogs = async (t: TenantFixture) => {
        await insertExecutionLog(seedEm, {
          ruleId: t.activeRuleId,
          tenantId: t.tenantId,
          organizationId: t.organizationId,
          entityType: t.entityType,
          executionResult: 'SUCCESS',
          executedAt: pastWindow,
        })
        await insertExecutionLog(seedEm, {
          ruleId: t.disabledRuleId,
          tenantId: t.tenantId,
          organizationId: t.organizationId,
          entityType: t.entityType,
          executionResult: 'FAILURE',
          executedAt: pastWindow,
        })
        await insertExecutionLog(seedEm, {
          ruleId: t.softDeletedRuleId,
          tenantId: t.tenantId,
          organizationId: null,
          entityType: t.entityType,
          executionResult: 'ERROR',
          executedAt: veryOld,
        })

        const youngSuccess = await insertExecutionLog(seedEm, {
          ruleId: t.activeRuleId,
          tenantId: t.tenantId,
          organizationId: t.organizationId,
          entityType: t.entityType,
          executionResult: 'SUCCESS',
          executedAt: insideWindow,
        })
        const youngFailure = await insertExecutionLog(seedEm, {
          ruleId: t.disabledRuleId,
          tenantId: t.tenantId,
          organizationId: t.organizationId,
          entityType: t.entityType,
          executionResult: 'FAILURE',
          executedAt: insideWindow,
        })
        const youngError = await insertExecutionLog(seedEm, {
          ruleId: t.softDeletedRuleId,
          tenantId: t.tenantId,
          organizationId: null,
          entityType: t.entityType,
          executionResult: 'ERROR',
          executedAt: insideWindow,
        })

        return [youngSuccess, youngFailure, youngError]
      }

      const keptA = await seedLogs(tenantA)
      const keptB = await seedLogs(tenantB)
      const expectedKeptLogs = [...keptA, ...keptB].sort()

      await withEnvVars({ [RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]: undefined }, async () => {
        const ctx = makeWorkerContext(container)

        // Unrelated module job leaves everything untouched.
        await businessRulesWorker.default(makeWorkerJob({ module: 'auth' }), ctx)
        expect(await readScopedIds(getEm(container), 'rule_execution_logs', tenantIds)).toHaveLength(
          12,
        )

        // First prune removes old evaluation logs across both tenants.
        await businessRulesWorker.default(makeWorkerJob({ module: BUSINESS_RULES_MODULE_ID }), ctx)
        expect(await readScopedIds(getEm(container), 'rule_execution_logs', tenantIds)).toEqual(
          expectedKeptLogs,
        )
        expect(await readScopedIds(getEm(container), 'business_rules', tenantIds)).toEqual(
          [
            tenantA.activeRuleId,
            tenantA.disabledRuleId,
            tenantA.softDeletedRuleId,
            tenantB.activeRuleId,
            tenantB.disabledRuleId,
            tenantB.softDeletedRuleId,
          ].sort(),
        )
        expect(await readScopedIds(getEm(container), 'rule_sets', tenantIds)).toEqual(
          [tenantA.ruleSetId, tenantB.ruleSetId].sort(),
        )
        expect(await readScopedIds(getEm(container), 'rule_set_members', tenantIds)).toEqual(
          [tenantA.memberId, tenantB.memberId].sort(),
        )

        // Second run is a clean no-op.
        const second = await businessRulesWorker.handleBusinessRulesRetentionPruneJob(
          makeWorkerJob({
            module: BUSINESS_RULES_MODULE_ID,
            tenantId: null,
            organizationId: null,
            _idempotencyKey: `tc-br-ret-idempotent-${randomUUID()}`,
          }),
          ctx,
          { continuationQueue: null, logReport: false },
        )
        expect(second?.totalAffected).toBe(0)
        expect(second?.errors).toEqual([])
        expect(await readScopedIds(getEm(container), 'rule_execution_logs', tenantIds)).toEqual(
          expectedKeptLogs,
        )
      })

      // Active business-rule regression checks after pruning.
      for (const t of [tenantA, tenantB]) {
        const allowed = await executeRules(getEm(container), {
          entityType: t.entityType,
          entityId: randomUUID(),
          eventType: t.eventType,
          data: { amount: 50 },
          tenantId: t.tenantId,
          organizationId: t.organizationId,
        })
        expect(allowed.allowed).toBe(true)
        expect(allowed.executedRules).toHaveLength(1)
        expect(allowed.logIds).toHaveLength(1)

        const blocked = await executeRuleByRuleId(getEm(container), {
          ruleId: t.activeRuleCode,
          entityType: t.entityType,
          entityId: randomUUID(),
          eventType: t.eventType,
          data: { amount: 0 },
          tenantId: t.tenantId,
          organizationId: t.organizationId,
        })
        expect(blocked.success).toBe(true)
        expect(blocked.conditionResult).toBe(false)
        expect(blocked.logId).toBeDefined()
      }
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('honors 0 opt-off across both tenants without deleting eligible old logs', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []

    try {
      const veryOld = new Date(Date.now() - 90 * DAY_MS)
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'opt-a', veryOld)
      const tenantB = await createTenantFixture(seedEm, 'opt-b', veryOld)
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      const logIds = [
        await insertExecutionLog(seedEm, {
          ruleId: tenantA.activeRuleId,
          tenantId: tenantA.tenantId,
          organizationId: tenantA.organizationId,
          entityType: tenantA.entityType,
          executionResult: 'SUCCESS',
          executedAt: veryOld,
        }),
        await insertExecutionLog(seedEm, {
          ruleId: tenantB.activeRuleId,
          tenantId: tenantB.tenantId,
          organizationId: tenantB.organizationId,
          entityType: tenantB.entityType,
          executionResult: 'ERROR',
          executedAt: veryOld,
        }),
      ].sort()

      const [retentionMod, businessRulesWorker] = await Promise.all([
        importFromAppRuntime<typeof import('../lib/retention')>(
          '@open-mercato/core/modules/business_rules/lib/retention',
        ),
        importFromAppRuntime<typeof import('../workers/retention-prune')>(
          '@open-mercato/core/modules/business_rules/workers/retention-prune',
        ),
      ])
      const { BUSINESS_RULES_MODULE_ID, RULE_EXECUTION_LOGS_RETENTION_ENV_VAR } = retentionMod

      await withEnvVars({ [RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]: '0' }, async () => {
        const res = await businessRulesWorker.handleBusinessRulesRetentionPruneJob(
          makeWorkerJob({ module: BUSINESS_RULES_MODULE_ID }),
          makeWorkerContext(container),
          { continuationQueue: null, logReport: false },
        )
        expect(res?.results[0]?.disabled).toBe(true)
        expect(res?.totalAffected).toBe(0)
        expect(await readScopedIds(getEm(container), 'rule_execution_logs', tenantIds)).toEqual(
          logIds,
        )
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('drains bounded batches across coalesced continuations', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []

    try {
      const oldAt = new Date(Date.now() - 45 * DAY_MS)
      const freshAt = new Date(Date.now() - 2 * DAY_MS)
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'batch-a', oldAt)
      const tenantB = await createTenantFixture(seedEm, 'batch-b', oldAt)
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      for (let i = 0; i < 3; i += 1) {
        await insertExecutionLog(seedEm, {
          ruleId: tenantA.activeRuleId,
          tenantId: tenantA.tenantId,
          organizationId: tenantA.organizationId,
          entityType: tenantA.entityType,
          executionResult: 'SUCCESS',
          executedAt: oldAt,
        })
      }
      for (let i = 0; i < 2; i += 1) {
        await insertExecutionLog(seedEm, {
          ruleId: tenantB.activeRuleId,
          tenantId: tenantB.tenantId,
          organizationId: tenantB.organizationId,
          entityType: tenantB.entityType,
          executionResult: 'FAILURE',
          executedAt: oldAt,
        })
      }

      const keptA = await insertExecutionLog(seedEm, {
        ruleId: tenantA.activeRuleId,
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        entityType: tenantA.entityType,
        executionResult: 'SUCCESS',
        executedAt: freshAt,
      })
      const keptB = await insertExecutionLog(seedEm, {
        ruleId: tenantB.activeRuleId,
        tenantId: tenantB.tenantId,
        organizationId: tenantB.organizationId,
        entityType: tenantB.entityType,
        executionResult: 'ERROR',
        executedAt: freshAt,
      })

      const [retentionMod, businessRulesWorker] = await Promise.all([
        importFromAppRuntime<typeof import('../lib/retention')>(
          '@open-mercato/core/modules/business_rules/lib/retention',
        ),
        importFromAppRuntime<typeof import('../workers/retention-prune')>(
          '@open-mercato/core/modules/business_rules/workers/retention-prune',
        ),
      ])
      const { BUSINESS_RULES_MODULE_ID, RULE_EXECUTION_LOGS_RETENTION_ENV_VAR } = retentionMod

      await withEnvVars({ [RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]: undefined }, async () => {
        const ctx = makeWorkerContext(container)
        const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
        const continuationQueue = {
          enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
            queued.push({ payload, options })
          },
        }

        const first = await businessRulesWorker.handleBusinessRulesRetentionPruneJob(
          makeWorkerJob({ module: BUSINESS_RULES_MODULE_ID }),
          ctx,
          { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
        )
        expect(first?.hasMore).toBe(true)
        expect(first?.continuationQueued).toBe(true)
        expect(queued).toEqual([
          {
            payload: { module: BUSINESS_RULES_MODULE_ID },
            options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${BUSINESS_RULES_MODULE_ID}` } },
          },
        ])

        let rounds = 1
        while (queued.length > 0 && rounds < 15) {
          const next = queued.shift()!
          rounds += 1
          await businessRulesWorker.handleBusinessRulesRetentionPruneJob(
            makeWorkerJob(next.payload),
            ctx,
            { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
          )
        }

        expect(queued).toHaveLength(0)
        expect(await readScopedIds(getEm(container), 'rule_execution_logs', tenantIds)).toEqual(
          [keptA, keptB].sort(),
        )
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('setup.seedDefaults registers system schedule for business_rules and preserves administrator disabled state', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    test.skip(
      typeof container.hasRegistration !== 'function' ||
        !container.hasRegistration('schedulerService'),
      'schedulerService is not registered in this app runtime',
    )

    const retentionMod = await importFromAppRuntime<typeof import('../lib/retention')>(
      '@open-mercato/core/modules/business_rules/lib/retention',
    )
    const { BUSINESS_RULES_MODULE_ID, BUSINESS_RULES_RETENTION_SCHEDULE_KEY } = retentionMod
    const scheduleId = stableScheduleUuid(BUSINESS_RULES_RETENTION_SCHEDULE_KEY)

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
      const businessRulesSetup = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/business_rules/setup',
      )

      await businessRulesSetup.setup.seedDefaults?.({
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
        target_payload: { module: BUSINESS_RULES_MODULE_ID },
        source_module: BUSINESS_RULES_MODULE_ID,
      })

      await getEm(container).execute('update scheduled_jobs set is_enabled = false where id = ?', [
        scheduleId,
      ])

      await businessRulesSetup.setup.seedDefaults?.({
        container,
        em: container.resolve<EntityManager>('em'),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      })

      const [afterRerun] = await getEm(container).execute<
        Array<{ id: string; is_enabled: boolean }>
      >('select id, is_enabled from scheduled_jobs where id = ?', [scheduleId])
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
})
