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
  BusinessRule,
  RuleExecutionLog,
  RuleSet,
  RuleSetMember,
  type ExecutionResult,
} from '../../data/entities'
import {
  BUSINESS_RULES_MODULE_ID,
  BUSINESS_RULES_RETENTION_SCHEDULE_KEY,
  DEFAULT_RULE_EXECUTION_LOGS_RETENTION_DAYS,
  RULE_EXECUTION_LOGS_RETENTION_ENV_VAR,
} from '../../lib/retention'
import { executeRuleByRuleId, executeRules } from '../../lib/rule-engine'
import {
  BUSINESS_RULES_RETENTION_INDEXES,
  Migration20261214234000_business_rules_retention_indexes,
} from '../../migrations/Migration20261214234000_business_rules_retention_indexes'
import { setup as businessRulesSetup } from '../../setup'
import businessRulesRetentionHandle, { handleBusinessRulesRetentionPruneJob } from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const LOGS_WINDOW_MS = DEFAULT_RULE_EXECUTION_LOGS_RETENTION_DAYS * DAY_MS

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
    id: `pg-business-rules-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describeWithPostgres('TC-BUSINESS-RULES-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    logs: process.env[RULE_EXECUTION_LOGS_RETENTION_ENV_VAR],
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
      jobId: `pg-business-rules-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function seedTenantRules(label: string, createdAt: Date) {
    const f = fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const activeRuleId = randomUUID()
    const disabledRuleId = randomUUID()
    const softDeletedRuleId = randomUUID()
    const ruleSetId = randomUUID()
    const memberId = randomUUID()
    const activeRuleCode = `RET_GUARD_${label.toUpperCase()}_${activeRuleId.slice(0, 6)}`
    const entityType = `retention_order_${label}`
    const eventType = 'before_submit'

    const guardCondition = JSON.stringify({
      field: 'amount',
      operator: '>',
      value: 0,
    })

    await f.execute(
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

    await f.execute(
      `insert into business_rules
        (id, rule_id, rule_name, description, rule_type, entity_type, event_type,
         condition_expression, enabled, priority, version, tenant_id, organization_id,
         created_at, updated_at, deleted_at)
       values (?, ?, ?, 'Disabled validation rule', 'VALIDATION', ?, ?, ?::jsonb, false, 100, 1, ?, ?, ?, ?, null)`,
      [
        disabledRuleId,
        `RET_DISABLED_${label.toUpperCase()}_${disabledRuleId.slice(0, 6)}`,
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

    await f.execute(
      `insert into business_rules
        (id, rule_id, rule_name, description, rule_type, entity_type, event_type,
         condition_expression, enabled, priority, version, tenant_id, organization_id,
         created_at, updated_at, deleted_at)
       values (?, ?, ?, 'Soft-deleted historical rule', 'ACTION', ?, ?, ?::jsonb, false, 100, 1, ?, ?, ?, ?, ?)`,
      [
        softDeletedRuleId,
        `RET_DELETED_${label.toUpperCase()}_${softDeletedRuleId.slice(0, 6)}`,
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

    await f.execute(
      `insert into rule_sets
        (id, set_id, set_name, description, enabled, tenant_id, organization_id,
         created_at, updated_at, deleted_at)
       values (?, ?, ?, 'Active rule set', true, ?, ?, ?, ?, null)`,
      [
        ruleSetId,
        `RET_SET_${label.toUpperCase()}_${ruleSetId.slice(0, 6)}`,
        `Active Set ${label}`,
        tenantId,
        organizationId,
        createdAt,
        createdAt,
      ],
    )

    await f.execute(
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

  async function insertExecutionLog(input: {
    ruleId: string
    tenantId: string
    organizationId: string | null
    entityType: string
    executionResult: ExecutionResult
    executedAt: Date
    inputContext?: Record<string, unknown>
    outputContext?: Record<string, unknown>
    errorMessage?: string | null
  }): Promise<string> {
    const rows = await fork().execute<Array<{ id: string | number }>>(
      `insert into rule_execution_logs
        (rule_id, entity_id, entity_type, execution_result, input_context, output_context,
         error_message, execution_time_ms, executed_at, tenant_id, organization_id, executed_by)
       values (?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, 12, ?, ?, ?, 'retention-fixture')
       returning id`,
      [
        input.ruleId,
        randomUUID(),
        input.entityType,
        input.executionResult,
        JSON.stringify(input.inputContext ?? { customerEmail: 'fixture@example.invalid', amount: 100 }),
        JSON.stringify(input.outputContext ?? { passed: input.executionResult === 'SUCCESS' }),
        input.errorMessage ?? null,
        input.executedAt,
        input.tenantId,
        input.organizationId,
      ],
    )
    return String(rows[0]!.id)
  }

  async function readIds(
    table: 'business_rules' | 'rule_execution_logs' | 'rule_sets' | 'rule_set_members',
  ): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string | number }>>(
      `select id from ${table} order by id asc`,
    )
    return rows.map((row) => String(row.id)).sort()
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'business_rules_ret_pg_test',
        POSTGRES_USER: 'business_rules_ret_pg_test',
        POSTGRES_PASSWORD: 'business_rules_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'business_rules_ret_pg_test',
      user: 'business_rules_ret_pg_test',
      password: 'business_rules_ret_pg_test',
      entities: [BusinessRule, RuleExecutionLog, RuleSet, RuleSetMember],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]
    const f = fork()
    await f.execute('delete from rule_execution_logs')
    await f.execute('delete from rule_set_members')
    await f.execute('delete from rule_sets')
    await f.execute('delete from business_rules')
  })

  afterAll(async () => {
    if (savedEnv.logs === undefined) delete process.env[RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]
    else process.env[RULE_EXECUTION_LOGS_RETENTION_ENV_VAR] = savedEnv.logs

    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('prunes old evaluation logs across two tenants regardless of execution_result, preserves young logs & rule definitions, is idempotent, and keeps active rules working', async () => {
    const now = Date.now()
    const veryOld = new Date(now - 90 * DAY_MS)
    const pastWindow = new Date(now - LOGS_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - LOGS_WINDOW_MS + HOUR_MS)

    const tenantA = await seedTenantRules('a', veryOld)
    const tenantB = await seedTenantRules('b', veryOld)

    const seedLogsForTenant = async (t: typeof tenantA) => {
      // Eligible old logs across all execution results, nullable org, active/disabled/deleted rules.
      await insertExecutionLog({
        ruleId: t.activeRuleId,
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        entityType: t.entityType,
        executionResult: 'SUCCESS',
        executedAt: pastWindow,
      })
      await insertExecutionLog({
        ruleId: t.disabledRuleId,
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        entityType: t.entityType,
        executionResult: 'FAILURE',
        executedAt: pastWindow,
      })
      await insertExecutionLog({
        ruleId: t.softDeletedRuleId,
        tenantId: t.tenantId,
        organizationId: null,
        entityType: t.entityType,
        executionResult: 'ERROR',
        executedAt: veryOld,
        errorMessage: 'Historical evaluation failure',
      })

      // Young logs inside 30-day window — must stay across all states.
      const youngSuccess = await insertExecutionLog({
        ruleId: t.activeRuleId,
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        entityType: t.entityType,
        executionResult: 'SUCCESS',
        executedAt: insideWindow,
      })
      const youngFailure = await insertExecutionLog({
        ruleId: t.disabledRuleId,
        tenantId: t.tenantId,
        organizationId: t.organizationId,
        entityType: t.entityType,
        executionResult: 'FAILURE',
        executedAt: insideWindow,
      })
      const youngErrorNullOrg = await insertExecutionLog({
        ruleId: t.softDeletedRuleId,
        tenantId: t.tenantId,
        organizationId: null,
        entityType: t.entityType,
        executionResult: 'ERROR',
        executedAt: insideWindow,
      })

      return {
        keptLogs: [youngSuccess, youngFailure, youngErrorNullOrg],
      }
    }

    const a = await seedLogsForTenant(tenantA)
    const b = await seedLogsForTenant(tenantB)
    const ctx = makeContext()

    const expectedRules = [
      tenantA.activeRuleId,
      tenantA.disabledRuleId,
      tenantA.softDeletedRuleId,
      tenantB.activeRuleId,
      tenantB.disabledRuleId,
      tenantB.softDeletedRuleId,
    ].sort()
    const expectedSets = [tenantA.ruleSetId, tenantB.ruleSetId].sort()
    const expectedMembers = [tenantA.memberId, tenantB.memberId].sort()

    // Cross-module payload isolation: another module's job must touch nothing.
    await businessRulesRetentionHandle(makeJob({ module: 'auth' }), ctx)
    expect(await readIds('rule_execution_logs')).toHaveLength(12)

    // Run business_rules retention pruner.
    await businessRulesRetentionHandle(makeJob({ module: BUSINESS_RULES_MODULE_ID }), ctx)

    const expectedKeptLogs = [...a.keptLogs, ...b.keptLogs].sort()
    expect(await readIds('rule_execution_logs')).toEqual(expectedKeptLogs)
    expect(await readIds('business_rules')).toEqual(expectedRules)
    expect(await readIds('rule_sets')).toEqual(expectedSets)
    expect(await readIds('rule_set_members')).toEqual(expectedMembers)

    // Second run (with scheduler envelope fields) must be an exact no-op.
    const secondRun = await handleBusinessRulesRetentionPruneJob(
      makeJob({
        module: BUSINESS_RULES_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: `rerun-br-${randomUUID()}`,
      }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(secondRun?.totalAffected).toBe(0)
    expect(secondRun?.errors).toEqual([])
    expect(await readIds('rule_execution_logs')).toEqual(expectedKeptLogs)

    // Active business-rule regression checks across both tenants after pruning.
    for (const t of [tenantA, tenantB]) {
      const allowedResult = await executeRules(fork(), {
        entityType: t.entityType,
        entityId: randomUUID(),
        eventType: t.eventType,
        data: { amount: 250 },
        tenantId: t.tenantId,
        organizationId: t.organizationId,
      })
      expect(allowedResult.allowed).toBe(true)
      expect(allowedResult.executedRules).toHaveLength(1)
      expect(allowedResult.executedRules[0]?.rule.id).toBe(t.activeRuleId)
      expect(allowedResult.logIds).toHaveLength(1)

      const blockedResult = await executeRuleByRuleId(fork(), {
        ruleId: t.activeRuleCode,
        entityType: t.entityType,
        entityId: randomUUID(),
        eventType: t.eventType,
        data: { amount: 0 },
        tenantId: t.tenantId,
        organizationId: t.organizationId,
      })
      expect(blockedResult.success).toBe(true)
      expect(blockedResult.conditionResult).toBe(false)
      expect(blockedResult.logId).toBeDefined()
    }

    // Fresh evaluations wrote 4 new logs while keeping the 6 young logs intact.
    expect(await readIds('rule_execution_logs')).toHaveLength(10)
  })

  it('honors 0 opt-off across both tenants without deleting eligible old logs', async () => {
    const veryOld = new Date(Date.now() - 90 * DAY_MS)
    const tenantA = await seedTenantRules('opt-a', veryOld)
    const tenantB = await seedTenantRules('opt-b', veryOld)

    const logIds = [
      await insertExecutionLog({
        ruleId: tenantA.activeRuleId,
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        entityType: tenantA.entityType,
        executionResult: 'SUCCESS',
        executedAt: veryOld,
      }),
      await insertExecutionLog({
        ruleId: tenantB.activeRuleId,
        tenantId: tenantB.tenantId,
        organizationId: tenantB.organizationId,
        entityType: tenantB.entityType,
        executionResult: 'ERROR',
        executedAt: veryOld,
      }),
    ].sort()

    process.env[RULE_EXECUTION_LOGS_RETENTION_ENV_VAR] = '0'
    const result = await handleBusinessRulesRetentionPruneJob(
      makeJob({ module: BUSINESS_RULES_MODULE_ID }),
      makeContext(),
      { continuationQueue: null, logReport: false },
    )

    expect(result?.results[0]?.disabled).toBe(true)
    expect(result?.totalAffected).toBe(0)
    expect(await readIds('rule_execution_logs')).toEqual(logIds)
  })

  it('drains bounded batches across coalesced continuations without touching young logs or rule definitions', async () => {
    const oldAt = new Date(Date.now() - 45 * DAY_MS)
    const freshAt = new Date(Date.now() - 2 * DAY_MS)
    const tenantA = await seedTenantRules('batch-a', oldAt)
    const tenantB = await seedTenantRules('batch-b', oldAt)

    for (let i = 0; i < 3; i += 1) {
      await insertExecutionLog({
        ruleId: tenantA.activeRuleId,
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
        entityType: tenantA.entityType,
        executionResult: 'SUCCESS',
        executedAt: oldAt,
      })
    }
    for (let i = 0; i < 2; i += 1) {
      await insertExecutionLog({
        ruleId: tenantB.activeRuleId,
        tenantId: tenantB.tenantId,
        organizationId: tenantB.organizationId,
        entityType: tenantB.entityType,
        executionResult: 'FAILURE',
        executedAt: oldAt,
      })
    }

    const keptFreshA = await insertExecutionLog({
      ruleId: tenantA.activeRuleId,
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      entityType: tenantA.entityType,
      executionResult: 'SUCCESS',
      executedAt: freshAt,
    })
    const keptFreshB = await insertExecutionLog({
      ruleId: tenantB.activeRuleId,
      tenantId: tenantB.tenantId,
      organizationId: tenantB.organizationId,
      entityType: tenantB.entityType,
      executionResult: 'ERROR',
      executedAt: freshAt,
    })

    const ctx = makeContext()
    const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const continuationQueue = {
      enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
        queued.push({ payload, options })
      },
    }

    const first = await handleBusinessRulesRetentionPruneJob(
      makeJob({ module: BUSINESS_RULES_MODULE_ID }),
      ctx,
      { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
    )
    expect(first?.hasMore).toBe(true)
    expect(first?.continuationQueued).toBe(true)
    expect(first?.totalAffected).toBe(2)
    expect(queued).toEqual([
      {
        payload: { module: BUSINESS_RULES_MODULE_ID },
        options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${BUSINESS_RULES_MODULE_ID}` } },
      },
    ])

    let rounds = 1
    while (queued.length > 0 && rounds < 10) {
      const next = queued.shift()!
      rounds += 1
      await handleBusinessRulesRetentionPruneJob(
        makeJob(next.payload),
        ctx,
        { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
      )
    }

    expect(queued).toHaveLength(0)
    expect(await readIds('rule_execution_logs')).toEqual([keptFreshA, keptFreshB].sort())
    expect(await readIds('business_rules')).toHaveLength(6)
    expect(await readIds('rule_sets')).toHaveLength(2)
    expect(await readIds('rule_set_members')).toHaveLength(2)
  })

  it('applies and rolls back the concurrent non-transactional executed_at index migration cleanly', async () => {
    const migration = Object.create(
      Migration20261214234000_business_rules_retention_indexes.prototype,
    ) as Migration20261214234000_business_rules_retention_indexes
    expect(migration.isTransactional()).toBe(false)

    const upSql = collectMigrationSql(Migration20261214234000_business_rules_retention_indexes, 'up')
    const downSql = collectMigrationSql(
      Migration20261214234000_business_rules_retention_indexes,
      'down',
    )
    const expectedIndexes = BUSINESS_RULES_RETENTION_INDEXES.map((entry) => entry.name)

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

  it('registers the system schedule idempotently from business_rules setup without re-enabling disabled schedules', async () => {
    const schedules = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name !== 'schedulerService') throw new Error(`unexpected resolve(${name})`)
        return {
          register: async (reg: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
            const existing = schedules.get(reg.id)
            const isEnabled =
              reg.isEnabled !== undefined ? reg.isEnabled : (existing?.isEnabled ?? true)
            schedules.set(reg.id, { ...reg, isEnabled })
          },
        }
      },
    }

    await businessRulesSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    const scheduleId = stableScheduleUuid(BUSINESS_RULES_RETENTION_SCHEDULE_KEY)
    expect(schedules.get(scheduleId)).toMatchObject({
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: BUSINESS_RULES_MODULE_ID },
      sourceModule: BUSINESS_RULES_MODULE_ID,
      isEnabled: true,
    })

    schedules.get(scheduleId)!.isEnabled = false

    await businessRulesSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
  })
})
