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
  EntityIndexCoverage,
  EntityIndexJob,
  EntityIndexRow,
  IndexerErrorLog,
  IndexerStatusLog,
  SearchTokenBackfillState,
  SearchTokenEntityType,
  SearchTokenField,
} from '../../data/entities'
import {
  DEFAULT_INDEXER_ERROR_LOGS_RETENTION_DAYS,
  INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME,
  INDEXER_ERROR_LOGS_RETENTION_ENV_VAR,
  INDEXER_ERROR_LOGS_TABLE,
  QUERY_INDEX_MODULE_ID,
  QUERY_INDEX_RETENTION_SCHEDULE_KEY,
} from '../../lib/retention'
import { Migration20261208000000_query_index_compact_search_tokens } from '../../migrations/Migration20261208000000_query_index_compact_search_tokens'
import { setup as queryIndexSetup } from '../../setup'
import queryIndexRetentionHandle, { handleQueryIndexRetentionPruneJob } from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const ERROR_LOG_WINDOW_MS = DEFAULT_INDEXER_ERROR_LOGS_RETENTION_DAYS * DAY_MS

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
    id: `pg-query-index-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describeWithPostgres('TC-QUERY-INDEX-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    errorLogs: process.env[INDEXER_ERROR_LOGS_RETENTION_ENV_VAR],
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
      jobId: `pg-query-index-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function insertErrorLog(input: {
    tenantId: string | null
    organizationId: string | null
    entityType: string
    occurredAt: Date
    message?: string
    payload?: Record<string, unknown>
    stack?: string
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into indexer_error_logs
        (id, source, handler, entity_type, record_id, tenant_id, organization_id, payload, message, stack, occurred_at)
       values (?, 'query_index', 'event:query_index.upsert_one', ?, ?, ?, ?, ?::jsonb, ?, ?, ?)`,
      [
        id,
        input.entityType,
        randomUUID(),
        input.tenantId,
        input.organizationId,
        JSON.stringify(input.payload ?? { fixture: true, subjectEmail: 'fixture-subject@example.invalid' }),
        input.message ?? 'Fixture indexer failure',
        input.stack ?? 'Error: fixture\n    at indexer.ts:1:1',
        input.occurredAt,
      ],
    )
    return id
  }

  async function insertStatusLog(input: {
    tenantId: string | null
    organizationId: string | null
    entityType: string
    occurredAt: Date
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into indexer_status_logs
        (id, source, handler, level, entity_type, record_id, tenant_id, organization_id, message, details, occurred_at)
       values (?, 'query_index', 'event:query_index.reindex', 'info', ?, null, ?, ?, 'Fixture status log', '{"ok":true}'::jsonb, ?)`,
      [id, input.entityType, input.tenantId, input.organizationId, input.occurredAt],
    )
    return id
  }

  async function insertEntityIndex(input: {
    entityType: string
    entityId: string
    tenantId: string
    organizationId: string
    doc: Record<string, unknown>
    createdAt: Date
    deletedAt?: Date | null
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into entity_indexes
        (id, entity_type, entity_id, organization_id, tenant_id, doc, index_version, created_at, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?::jsonb, 1, ?, ?, ?)`,
      [
        id,
        input.entityType,
        input.entityId,
        input.organizationId,
        input.tenantId,
        JSON.stringify(input.doc),
        input.createdAt,
        input.createdAt,
        input.deletedAt ?? null,
      ],
    )
    return id
  }

  async function insertCoverage(input: {
    entityType: string
    tenantId: string
    organizationId: string
    refreshedAt: Date
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into entity_index_coverage
        (id, entity_type, tenant_id, organization_id, with_deleted, base_count, indexed_count, vector_indexed_count, refreshed_at)
       values (?, ?, ?, ?, false, 10, 10, 0, ?)`,
      [id, input.entityType, input.tenantId, input.organizationId, input.refreshedAt],
    )
    return id
  }

  async function insertIndexJob(input: {
    entityType: string
    tenantId: string
    organizationId: string
    startedAt: Date
    finishedAt: Date
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into entity_index_jobs
        (id, entity_type, organization_id, tenant_id, status, processed_count, total_count, started_at, finished_at, heartbeat_at)
       values (?, ?, ?, ?, 'reindexing', 10, 10, ?, ?, ?)`,
      [id, input.entityType, input.organizationId, input.tenantId, input.startedAt, input.finishedAt, input.finishedAt],
    )
    return id
  }

  async function ensureTokenDictionary(entityTypeName: string, fieldName: string): Promise<{
    entityTypeId: number
    fieldId: number
  }> {
    const f = fork()
    await f.execute(
      `insert into search_token_entity_types (name) values (?) on conflict (name) do nothing`,
      [entityTypeName],
    )
    await f.execute(
      `insert into search_token_fields (name) values (?) on conflict (name) do nothing`,
      [fieldName],
    )
    const [etRow] = await f.execute<Array<{ id: number }>>(
      `select id from search_token_entity_types where name = ?`,
      [entityTypeName],
    )
    const [fieldRow] = await f.execute<Array<{ id: number }>>(
      `select id from search_token_fields where name = ?`,
      [fieldName],
    )
    return { entityTypeId: Number(etRow.id), fieldId: Number(fieldRow.id) }
  }

  async function insertCompactSearchToken(input: {
    tokenHash: string
    tenantId: string
    organizationId: string
    entityId: string
    entityTypeId: number
    fieldId: number
    createdAt: Date
  }): Promise<void> {
    await fork().execute(
      `insert into search_tokens
        (token_hash, created_at, tenant_id, organization_id, entity_id, field, entity_type, key_version)
       values (?::bigint, ?, ?, ?, ?, ?, ?, 0)`,
      [
        input.tokenHash,
        input.createdAt,
        input.tenantId,
        input.organizationId,
        input.entityId,
        input.fieldId,
        input.entityTypeId,
      ],
    )
  }

  async function findScopedIndexedRecordByToken(input: {
    tenantId: string
    organizationId: string
    tokenHash: string
    entityTypeName: string
    entityTypeId: number
    fieldId: number
  }): Promise<Array<{ entity_id: string }>> {
    return fork().execute<Array<{ entity_id: string }>>(
      `select ei.entity_id
         from search_tokens st
         join entity_indexes ei
           on ei.entity_type = ?
          and ei.entity_id = st.entity_id::text
          and ei.tenant_id = st.tenant_id
          and ei.organization_id = st.organization_id
          and ei.deleted_at is null
        where st.tenant_id = ?
          and st.organization_id = ?
          and st.token_hash = ?::bigint
          and st.entity_type = ?
          and st.field = ?
        order by ei.entity_id asc`,
      [
        input.entityTypeName,
        input.tenantId,
        input.organizationId,
        input.tokenHash,
        input.entityTypeId,
        input.fieldId,
      ],
    )
  }

  async function readIds(
    table:
      | 'indexer_error_logs'
      | 'indexer_status_logs'
      | 'entity_indexes'
      | 'entity_index_coverage'
      | 'entity_index_jobs',
  ): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(`select id from ${table} order by id asc`)
    return rows.map((row) => row.id)
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'query_index_ret_pg_test',
        POSTGRES_USER: 'query_index_ret_pg_test',
        POSTGRES_PASSWORD: 'query_index_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'query_index_ret_pg_test',
      user: 'query_index_ret_pg_test',
      password: 'query_index_ret_pg_test',
      entities: [
        EntityIndexRow,
        EntityIndexJob,
        EntityIndexCoverage,
        IndexerErrorLog,
        IndexerStatusLog,
        SearchTokenEntityType,
        SearchTokenField,
        SearchTokenBackfillState,
      ],
      debug: false,
    })
    await orm.schema.create()

    // Provision compact search_tokens physical schema using the module migration.
    const compactSql = collectMigrationSql(Migration20261208000000_query_index_compact_search_tokens, 'up')
    for (const statement of compactSql) {
      await fork().execute(statement)
    }
  }, 120_000)

  beforeEach(async () => {
    delete process.env[INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]
    const f = fork()
    await f.execute('delete from indexer_error_logs')
    await f.execute('delete from indexer_status_logs')
    await f.execute('delete from entity_indexes')
    await f.execute('delete from entity_index_coverage')
    await f.execute('delete from entity_index_jobs')
    await f.execute('delete from search_tokens')
  })

  afterAll(async () => {
    if (savedEnv.errorLogs === undefined) delete process.env[INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]
    else process.env[INDEXER_ERROR_LOGS_RETENTION_ENV_VAR] = savedEnv.errorLogs

    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('prunes old tenant-scoped and tenant-less indexer_error_logs across two tenants, preserves young logs and active index/token/coverage/status/job controls, and is idempotent', async () => {
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }
    const entityType = 'customers:customer_entity'
    const now = Date.now()
    const pastWindow = new Date(now - ERROR_LOG_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - ERROR_LOG_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 90 * DAY_MS)

    const { entityTypeId, fieldId } = await ensureTokenDictionary(entityType, 'display_name')

    // Eligible old indexer_error_logs (Tenant A, Tenant B, and platform-wide tenant-less)
    await insertErrorLog({ ...tenantA, entityType, occurredAt: pastWindow, message: 'old tenant A' })
    await insertErrorLog({ ...tenantB, entityType, occurredAt: pastWindow, message: 'old tenant B' })
    await insertErrorLog({
      tenantId: null,
      organizationId: null,
      entityType,
      occurredAt: pastWindow,
      message: 'old tenantless',
    })

    // Young indexer_error_logs inside 30d window (must stay in all scopes)
    const youngA = await insertErrorLog({ ...tenantA, entityType, occurredAt: insideWindow, message: 'young tenant A' })
    const youngB = await insertErrorLog({ ...tenantB, entityType, occurredAt: insideWindow, message: 'young tenant B' })
    const youngTenantless = await insertErrorLog({
      tenantId: null,
      organizationId: null,
      entityType,
      occurredAt: insideWindow,
      message: 'young tenantless',
    })

    // Control rows across other query_index tables (all 90 days old — MUST stay untouched)
    const recordA = randomUUID()
    const recordB = randomUUID()
    const softDeletedRecordA = randomUUID()
    const softDeletedRecordB = randomUUID()

    const activeIdxA = await insertEntityIndex({
      entityType,
      entityId: recordA,
      ...tenantA,
      doc: { id: recordA, display_name: 'Tenant A Control' },
      createdAt: veryOld,
    })
    const activeIdxB = await insertEntityIndex({
      entityType,
      entityId: recordB,
      ...tenantB,
      doc: { id: recordB, display_name: 'Tenant B Control' },
      createdAt: veryOld,
    })
    const softDeletedIdxA = await insertEntityIndex({
      entityType,
      entityId: softDeletedRecordA,
      ...tenantA,
      doc: { id: softDeletedRecordA, display_name: 'Tenant A Soft Deleted' },
      createdAt: veryOld,
      deletedAt: veryOld,
    })
    const softDeletedIdxB = await insertEntityIndex({
      entityType,
      entityId: softDeletedRecordB,
      ...tenantB,
      doc: { id: softDeletedRecordB, display_name: 'Tenant B Soft Deleted' },
      createdAt: veryOld,
      deletedAt: veryOld,
    })

    const tokenHashA = '700000000000000001'
    const tokenHashB = '700000000000000002'
    await insertCompactSearchToken({
      tokenHash: tokenHashA,
      ...tenantA,
      entityId: recordA,
      entityTypeId,
      fieldId,
      createdAt: veryOld,
    })
    await insertCompactSearchToken({
      tokenHash: tokenHashB,
      ...tenantB,
      entityId: recordB,
      entityTypeId,
      fieldId,
      createdAt: veryOld,
    })

    const coverageA = await insertCoverage({ entityType, ...tenantA, refreshedAt: veryOld })
    const coverageB = await insertCoverage({ entityType, ...tenantB, refreshedAt: veryOld })
    const jobA = await insertIndexJob({ entityType, ...tenantA, startedAt: veryOld, finishedAt: veryOld })
    const jobB = await insertIndexJob({ entityType, ...tenantB, startedAt: veryOld, finishedAt: veryOld })
    const statusA = await insertStatusLog({ ...tenantA, entityType, occurredAt: veryOld })
    const statusB = await insertStatusLog({ ...tenantB, entityType, occurredAt: veryOld })
    const statusTenantless = await insertStatusLog({ tenantId: null, organizationId: null, entityType, occurredAt: veryOld })

    // Verify scoped search control matches before pruning.
    expect(
      await findScopedIndexedRecordByToken({
        ...tenantA,
        tokenHash: tokenHashA,
        entityTypeName: entityType,
        entityTypeId,
        fieldId,
      }),
    ).toEqual([{ entity_id: recordA }])
    expect(
      await findScopedIndexedRecordByToken({
        ...tenantB,
        tokenHash: tokenHashB,
        entityTypeName: entityType,
        entityTypeId,
        fieldId,
      }),
    ).toEqual([{ entity_id: recordB }])

    const ctx = makeContext()

    // Cross-module isolation: another module's job touches nothing.
    await queryIndexRetentionHandle(makeJob({ module: 'webhooks' }), ctx)
    expect(await readIds('indexer_error_logs')).toHaveLength(6)

    // Run query_index retention pruner.
    await queryIndexRetentionHandle(makeJob({ module: QUERY_INDEX_MODULE_ID }), ctx)

    const expectedErrorLogs = [youngA, youngB, youngTenantless].sort()
    const expectedIndexes = [activeIdxA, activeIdxB, softDeletedIdxA, softDeletedIdxB].sort()
    const expectedCoverage = [coverageA, coverageB].sort()
    const expectedJobs = [jobA, jobB].sort()
    const expectedStatusLogs = [statusA, statusB, statusTenantless].sort()

    expect(await readIds('indexer_error_logs')).toEqual(expectedErrorLogs)
    expect(await readIds('entity_indexes')).toEqual(expectedIndexes)
    expect(await readIds('entity_index_coverage')).toEqual(expectedCoverage)
    expect(await readIds('entity_index_jobs')).toEqual(expectedJobs)
    expect(await readIds('indexer_status_logs')).toEqual(expectedStatusLogs)

    // Scoped search token lookup controls still resolve each tenant's active record with tenant isolation.
    expect(
      await findScopedIndexedRecordByToken({
        ...tenantA,
        tokenHash: tokenHashA,
        entityTypeName: entityType,
        entityTypeId,
        fieldId,
      }),
    ).toEqual([{ entity_id: recordA }])
    expect(
      await findScopedIndexedRecordByToken({
        ...tenantB,
        tokenHash: tokenHashB,
        entityTypeName: entityType,
        entityTypeId,
        fieldId,
      }),
    ).toEqual([{ entity_id: recordB }])
    expect(
      await findScopedIndexedRecordByToken({
        ...tenantA,
        tokenHash: tokenHashB,
        entityTypeName: entityType,
        entityTypeId,
        fieldId,
      }),
    ).toEqual([])

    // Second run (with scheduler envelope fields) is strictly idempotent.
    const secondRun = await handleQueryIndexRetentionPruneJob(
      makeJob({
        module: QUERY_INDEX_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: `rerun-query-index-${randomUUID()}`,
      }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(secondRun?.totalAffected).toBe(0)
    expect(secondRun?.errors).toEqual([])
    expect(await readIds('indexer_error_logs')).toEqual(expectedErrorLogs)
    expect(await readIds('entity_indexes')).toEqual(expectedIndexes)
    expect(await readIds('entity_index_coverage')).toEqual(expectedCoverage)
  })

  it('honors 0 opt-off across both tenants and tenant-less rows without deleting anything', async () => {
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }
    const veryOld = new Date(Date.now() - 90 * DAY_MS)
    const entityType = 'customers:customer_entity'

    const seededIds = [
      await insertErrorLog({ ...tenantA, entityType, occurredAt: veryOld }),
      await insertErrorLog({ ...tenantB, entityType, occurredAt: veryOld }),
      await insertErrorLog({ tenantId: null, organizationId: null, entityType, occurredAt: veryOld }),
    ].sort()

    process.env[INDEXER_ERROR_LOGS_RETENTION_ENV_VAR] = '0'
    const disabledResult = await handleQueryIndexRetentionPruneJob(
      makeJob({ module: QUERY_INDEX_MODULE_ID }),
      makeContext(),
      { continuationQueue: null, logReport: false },
    )

    expect(disabledResult?.results[0]).toMatchObject({
      table: INDEXER_ERROR_LOGS_TABLE,
      disabled: true,
      windowDays: null,
      affected: 0,
      batches: 0,
    })
    expect(disabledResult?.totalAffected).toBe(0)
    expect(await readIds('indexer_error_logs')).toEqual(seededIds)
  })

  it('drains bounded batches across coalesced continuations for tenant-scoped and tenant-less rows', async () => {
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }
    const entityType = 'customers:customer_entity'
    const oldAt = new Date(Date.now() - 45 * DAY_MS)
    const freshAt = new Date(Date.now() - 2 * DAY_MS)

    await insertErrorLog({ ...tenantA, entityType, occurredAt: oldAt })
    await insertErrorLog({ ...tenantA, entityType, occurredAt: oldAt })
    await insertErrorLog({ ...tenantB, entityType, occurredAt: oldAt })
    await insertErrorLog({ ...tenantB, entityType, occurredAt: oldAt })
    await insertErrorLog({ tenantId: null, organizationId: null, entityType, occurredAt: oldAt })

    const keptFreshA = await insertErrorLog({ ...tenantA, entityType, occurredAt: freshAt })
    const keptFreshTenantless = await insertErrorLog({
      tenantId: null,
      organizationId: null,
      entityType,
      occurredAt: freshAt,
    })

    const ctx = makeContext()
    const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const continuationQueue = {
      enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
        queued.push({ payload, options })
      },
    }

    const first = await handleQueryIndexRetentionPruneJob(
      makeJob({ module: QUERY_INDEX_MODULE_ID }),
      ctx,
      { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
    )
    expect(first?.hasMore).toBe(true)
    expect(first?.continuationQueued).toBe(true)
    expect(first?.totalAffected).toBe(2)
    expect(queued).toEqual([
      {
        payload: { module: QUERY_INDEX_MODULE_ID },
        options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${QUERY_INDEX_MODULE_ID}` } },
      },
    ])

    let rounds = 1
    while (queued.length > 0 && rounds < 10) {
      const next = queued.shift()!
      rounds += 1
      await handleQueryIndexRetentionPruneJob(
        makeJob(next.payload),
        ctx,
        { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
      )
    }

    expect(queued).toHaveLength(0)
    expect(rounds).toBe(3)
    expect(await readIds('indexer_error_logs')).toEqual([keptFreshA, keptFreshTenantless].sort())
  })

  it('verifies pre-existing indexer_error_logs_occurred_idx is present, valid, and leads with occurred_at', async () => {
    const rows = await fork().execute<
      Array<{
        indexname: string
        tablename: string
        indisvalid: boolean
        leading_column: string | null
      }>
    >(
      `select i.indexname,
              i.tablename,
              pg_idx.indisvalid,
              a.attname as leading_column
         from pg_indexes i
         join pg_class idx_cls on idx_cls.relname = i.indexname
         join pg_index pg_idx on pg_idx.indexrelid = idx_cls.oid
         join pg_class tbl_cls on tbl_cls.oid = pg_idx.indrelid
         left join pg_attribute a
           on a.attrelid = tbl_cls.oid
          and a.attnum = pg_idx.indkey[0]
        where i.schemaname = 'public'
          and i.tablename = ?
          and i.indexname = ?`,
      [INDEXER_ERROR_LOGS_TABLE, INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME],
    )

    expect(rows).toEqual([
      {
        indexname: INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME,
        tablename: INDEXER_ERROR_LOGS_TABLE,
        indisvalid: true,
        leading_column: 'occurred_at',
      },
    ])
  })

  it('registers the system schedule idempotently from query_index setup without re-enabling disabled schedules', async () => {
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

    await queryIndexSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    const scheduleId = stableScheduleUuid(QUERY_INDEX_RETENTION_SCHEDULE_KEY)
    expect(schedules.get(scheduleId)).toMatchObject({
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: QUERY_INDEX_MODULE_ID },
      sourceModule: QUERY_INDEX_MODULE_ID,
      isEnabled: true,
    })

    schedules.get(scheduleId)!.isEnabled = false

    await queryIndexSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
  })
})
