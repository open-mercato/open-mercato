import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  DEFAULT_INDEXER_ERROR_LOGS_RETENTION_DAYS,
  INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME,
  INDEXER_ERROR_LOGS_RETENTION_ENV_VAR,
  INDEXER_ERROR_LOGS_TABLE,
  QUERY_INDEX_MODULE_ID,
  QUERY_INDEX_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'

export const integrationMeta = {
  dependsOnModules: ['query_index'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const ERROR_LOG_WINDOW_MS = DEFAULT_INDEXER_ERROR_LOGS_RETENTION_DAYS * DAY_MS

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
    id: `tc-query-index-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-query-index-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

type FixtureTracker = {
  entityType: string
  errorLogIds: string[]
  statusLogIds: string[]
  entityIndexIds: string[]
  coverageIds: string[]
  jobIds: string[]
  tokenEntityIds: string[]
}

function createFixtureTracker(label: string): FixtureTracker {
  return {
    entityType: `tc_qidx_ret:${label}_${randomUUID().slice(0, 8)}`,
    errorLogIds: [],
    statusLogIds: [],
    entityIndexIds: [],
    coverageIds: [],
    jobIds: [],
    tokenEntityIds: [],
  }
}

async function cleanupFixtureTracker(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  tracker: FixtureTracker,
): Promise<void> {
  const em = getEm(container)
  if (tracker.errorLogIds.length > 0) {
    const ph = tracker.errorLogIds.map(() => '?').join(', ')
    await em.execute(`delete from indexer_error_logs where id in (${ph})`, tracker.errorLogIds)
  }
  if (tracker.statusLogIds.length > 0) {
    const ph = tracker.statusLogIds.map(() => '?').join(', ')
    await em.execute(`delete from indexer_status_logs where id in (${ph})`, tracker.statusLogIds)
  }
  if (tracker.entityIndexIds.length > 0) {
    const ph = tracker.entityIndexIds.map(() => '?').join(', ')
    await em.execute(`delete from entity_indexes where id in (${ph})`, tracker.entityIndexIds)
  }
  if (tracker.coverageIds.length > 0) {
    const ph = tracker.coverageIds.map(() => '?').join(', ')
    await em.execute(`delete from entity_index_coverage where id in (${ph})`, tracker.coverageIds)
  }
  if (tracker.jobIds.length > 0) {
    const ph = tracker.jobIds.map(() => '?').join(', ')
    await em.execute(`delete from entity_index_jobs where id in (${ph})`, tracker.jobIds)
  }
  if (tracker.tokenEntityIds.length > 0) {
    const ph = tracker.tokenEntityIds.map(() => '?').join(', ')
    await em.execute(`delete from search_tokens where entity_id::text in (${ph})`, tracker.tokenEntityIds).catch(() => undefined)
  }
  await em.execute(`delete from search_token_entity_types where name = ?`, [tracker.entityType]).catch(() => undefined)
}

async function insertErrorLog(
  em: EntityManager,
  tracker: FixtureTracker,
  input: {
    tenantId: string | null
    organizationId: string | null
    occurredAt: Date
    message: string
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into indexer_error_logs
      (id, source, handler, entity_type, record_id, tenant_id, organization_id, payload, message, stack, occurred_at)
     values (?, 'query_index', 'event:query_index.upsert_one', ?, ?, ?, ?, '{"fixture":true}'::jsonb, ?, 'Error: fixture', ?)`,
    [
      id,
      tracker.entityType,
      randomUUID(),
      input.tenantId,
      input.organizationId,
      input.message,
      input.occurredAt,
    ],
  )
  tracker.errorLogIds.push(id)
  return id
}

async function insertStatusLog(
  em: EntityManager,
  tracker: FixtureTracker,
  input: {
    tenantId: string | null
    organizationId: string | null
    occurredAt: Date
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into indexer_status_logs
      (id, source, handler, level, entity_type, record_id, tenant_id, organization_id, message, details, occurred_at)
     values (?, 'query_index', 'event:query_index.reindex', 'info', ?, null, ?, ?, 'Fixture status log', '{"fixture":true}'::jsonb, ?)`,
    [id, tracker.entityType, input.tenantId, input.organizationId, input.occurredAt],
  )
  tracker.statusLogIds.push(id)
  return id
}

async function insertEntityIndex(
  em: EntityManager,
  tracker: FixtureTracker,
  input: {
    entityId: string
    tenantId: string
    organizationId: string
    createdAt: Date
    deletedAt?: Date | null
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into entity_indexes
      (id, entity_type, entity_id, organization_id, tenant_id, doc, index_version, created_at, updated_at, deleted_at)
     values (?, ?, ?, ?, ?, '{"fixture":true}'::jsonb, 1, ?, ?, ?)`,
    [
      id,
      tracker.entityType,
      input.entityId,
      input.organizationId,
      input.tenantId,
      input.createdAt,
      input.createdAt,
      input.deletedAt ?? null,
    ],
  )
  tracker.entityIndexIds.push(id)
  return id
}

async function insertCoverage(
  em: EntityManager,
  tracker: FixtureTracker,
  input: {
    tenantId: string
    organizationId: string
    refreshedAt: Date
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into entity_index_coverage
      (id, entity_type, tenant_id, organization_id, with_deleted, base_count, indexed_count, vector_indexed_count, refreshed_at)
     values (?, ?, ?, ?, false, 5, 5, 0, ?)`,
    [id, tracker.entityType, input.tenantId, input.organizationId, input.refreshedAt],
  )
  tracker.coverageIds.push(id)
  return id
}

async function insertIndexJob(
  em: EntityManager,
  tracker: FixtureTracker,
  input: {
    tenantId: string
    organizationId: string
    finishedAt: Date
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into entity_index_jobs
      (id, entity_type, organization_id, tenant_id, status, processed_count, total_count, started_at, finished_at, heartbeat_at)
     values (?, ?, ?, ?, 'reindexing', 5, 5, ?, ?, ?)`,
    [id, tracker.entityType, input.organizationId, input.tenantId, input.finishedAt, input.finishedAt, input.finishedAt],
  )
  tracker.jobIds.push(id)
  return id
}

async function insertSearchTokenControl(
  em: EntityManager,
  tracker: FixtureTracker,
  input: {
    tenantId: string
    organizationId: string
    entityId: string
    tokenHash: string
    createdAt: Date
  },
): Promise<{ mode: 'compact' | 'legacy'; entityTypeId?: number; fieldId?: number }> {
  const cols = await em.execute<Array<{ data_type: string }>>(
    `select data_type
       from information_schema.columns
      where table_schema = current_schema()
        and table_name = 'search_tokens'
        and column_name = 'token_hash'`,
  )
  const hashType = cols[0]?.data_type
  tracker.tokenEntityIds.push(input.entityId)

  if (hashType === 'bigint') {
    await em.execute(
      `insert into search_token_entity_types (name) values (?) on conflict (name) do nothing`,
      [tracker.entityType],
    )
    await em.execute(
      `insert into search_token_fields (name) values ('display_name') on conflict (name) do nothing`,
    )
    const [etRow] = await em.execute<Array<{ id: number }>>(
      `select id from search_token_entity_types where name = ?`,
      [tracker.entityType],
    )
    const [fieldRow] = await em.execute<Array<{ id: number }>>(
      `select id from search_token_fields where name = 'display_name'`,
    )
    const entityTypeId = Number(etRow.id)
    const fieldId = Number(fieldRow.id)
    await em.execute(
      `insert into search_tokens
        (token_hash, created_at, tenant_id, organization_id, entity_id, field, entity_type, key_version)
       values (?::bigint, ?, ?, ?, ?, ?, ?, 0)`,
      [
        input.tokenHash,
        input.createdAt,
        input.tenantId,
        input.organizationId,
        input.entityId,
        fieldId,
        entityTypeId,
      ],
    )
    return { mode: 'compact', entityTypeId, fieldId }
  }

  await em.execute(
    `insert into search_tokens
      (id, entity_type, entity_id, organization_id, tenant_id, field, token_hash, created_at)
     values (?, ?, ?, ?, ?, 'display_name', ?, ?)`,
    [
      randomUUID(),
      tracker.entityType,
      input.entityId,
      input.organizationId,
      input.tenantId,
      input.tokenHash,
      input.createdAt,
    ],
  )
  return { mode: 'legacy' }
}

async function readExistingIds(
  em: EntityManager,
  table:
    | 'indexer_error_logs'
    | 'indexer_status_logs'
    | 'entity_indexes'
    | 'entity_index_coverage'
    | 'entity_index_jobs',
  ids: string[],
): Promise<string[]> {
  if (ids.length === 0) return []
  const ph = ids.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ id: string }>>(
    `select id from ${table} where id in (${ph}) order by id asc`,
    ids,
  )
  return rows.map((row) => row.id)
}

test.describe('TC-QUERY-INDEX-RET-001: operational query_index retention pruner', () => {
  test('prunes old tenant-scoped and tenant-less indexer_error_logs across two tenants, preserves young logs and active index/token/coverage/status controls, and is idempotent', async ({
    appRuntime,
    request,
  }) => {
    const container = await appRuntime()
    const tracker = createFixtureTracker('main')
    const now = Date.now()
    const pastWindow = new Date(now - ERROR_LOG_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - ERROR_LOG_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 90 * DAY_MS)

    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }

    try {
      const seedEm = getEm(container)

      const oldTenantA = await insertErrorLog(seedEm, tracker, {
        ...tenantA,
        occurredAt: pastWindow,
        message: 'old error A',
      })
      const oldTenantB = await insertErrorLog(seedEm, tracker, {
        ...tenantB,
        occurredAt: pastWindow,
        message: 'old error B',
      })
      const oldTenantless = await insertErrorLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        occurredAt: pastWindow,
        message: 'old tenantless error',
      })

      const youngTenantA = await insertErrorLog(seedEm, tracker, {
        ...tenantA,
        occurredAt: insideWindow,
        message: 'young error A',
      })
      const youngTenantB = await insertErrorLog(seedEm, tracker, {
        ...tenantB,
        occurredAt: insideWindow,
        message: 'young error B',
      })
      const youngTenantless = await insertErrorLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        occurredAt: insideWindow,
        message: 'young tenantless error',
      })

      const recordA = randomUUID()
      const recordB = randomUUID()
      const activeIdxA = await insertEntityIndex(seedEm, tracker, {
        entityId: recordA,
        ...tenantA,
        createdAt: veryOld,
      })
      const activeIdxB = await insertEntityIndex(seedEm, tracker, {
        entityId: recordB,
        ...tenantB,
        createdAt: veryOld,
      })
      const softDeletedIdxA = await insertEntityIndex(seedEm, tracker, {
        entityId: randomUUID(),
        ...tenantA,
        createdAt: veryOld,
        deletedAt: veryOld,
      })
      const softDeletedIdxB = await insertEntityIndex(seedEm, tracker, {
        entityId: randomUUID(),
        ...tenantB,
        createdAt: veryOld,
        deletedAt: veryOld,
      })

      const tokenHashA = '710000000000000001'
      const tokenHashB = '710000000000000002'
      await insertSearchTokenControl(seedEm, tracker, {
        ...tenantA,
        entityId: recordA,
        tokenHash: tokenHashA,
        createdAt: veryOld,
      })
      await insertSearchTokenControl(seedEm, tracker, {
        ...tenantB,
        entityId: recordB,
        tokenHash: tokenHashB,
        createdAt: veryOld,
      })

      const coverageA = await insertCoverage(seedEm, tracker, { ...tenantA, refreshedAt: veryOld })
      const coverageB = await insertCoverage(seedEm, tracker, { ...tenantB, refreshedAt: veryOld })
      const jobA = await insertIndexJob(seedEm, tracker, { ...tenantA, finishedAt: veryOld })
      const jobB = await insertIndexJob(seedEm, tracker, { ...tenantB, finishedAt: veryOld })
      const statusA = await insertStatusLog(seedEm, tracker, { ...tenantA, occurredAt: veryOld })
      const statusB = await insertStatusLog(seedEm, tracker, { ...tenantB, occurredAt: veryOld })

      const queryIndexWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/query_index/workers/retention-prune',
      )

      await withEnvVars(
        { [INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]: undefined },
        async () => {
          const ctx = makeWorkerContext(container)

          // Cross-module payload isolation.
          await queryIndexWorker.default(makeWorkerJob({ module: 'webhooks' }), ctx)
          expect(await readExistingIds(getEm(container), 'indexer_error_logs', tracker.errorLogIds)).toHaveLength(6)

          // Run query_index retention pruner.
          await queryIndexWorker.default(makeWorkerJob({ module: QUERY_INDEX_MODULE_ID }), ctx)

          const expectedErrorLogs = [youngTenantA, youngTenantB, youngTenantless].sort()
          expect(await readExistingIds(getEm(container), 'indexer_error_logs', tracker.errorLogIds)).toEqual(
            expectedErrorLogs,
          )
          expect(await readExistingIds(getEm(container), 'indexer_error_logs', [oldTenantA, oldTenantB, oldTenantless])).toEqual(
            [],
          )

          // Active and soft-deleted entity_indexes, search_tokens, coverage, jobs, and status logs remain untouched.
          expect(await readExistingIds(getEm(container), 'entity_indexes', tracker.entityIndexIds)).toEqual(
            [activeIdxA, activeIdxB, softDeletedIdxA, softDeletedIdxB].sort(),
          )
          expect(await readExistingIds(getEm(container), 'entity_index_coverage', tracker.coverageIds)).toEqual(
            [coverageA, coverageB].sort(),
          )
          expect(await readExistingIds(getEm(container), 'entity_index_jobs', tracker.jobIds)).toEqual(
            [jobA, jobB].sort(),
          )
          expect(await readExistingIds(getEm(container), 'indexer_status_logs', tracker.statusLogIds)).toEqual(
            [statusA, statusB].sort(),
          )
          const survivingTokens = await getEm(container).execute<Array<{ entity_id: string }>>(
            `select entity_id::text as entity_id from search_tokens where entity_id::text in (?, ?) order by entity_id asc`,
            [recordA, recordB],
          )
          expect(survivingTokens.map((row) => row.entity_id)).toEqual([recordA, recordB].sort())

          // Authenticated status API control when a live app server is configured.
          if (process.env.BASE_URL?.trim()) {
            const superadminToken = await getAuthToken(request, 'superadmin')
            const response = await apiRequest(request, 'GET', '/api/query_index/status', {
              token: superadminToken,
              timeout: 60_000,
            })
            expect(response.status()).toBe(200)
            const body = await readJsonSafe<{ errors?: Array<{ id: string }> }>(response)
            const returnedIds = new Set((body?.errors ?? []).map((row) => row.id))
            expect(returnedIds.has(oldTenantless)).toBe(false)
            expect(returnedIds.has(oldTenantA)).toBe(false)
            expect(returnedIds.has(oldTenantB)).toBe(false)
          }

          // Second run (with scheduler envelope fields) changes nothing.
          await queryIndexWorker.default(
            makeWorkerJob({
              module: QUERY_INDEX_MODULE_ID,
              tenantId: null,
              organizationId: null,
              _idempotencyKey: `sched-qidx-${randomUUID()}`,
            }),
            ctx,
          )
          expect(await readExistingIds(getEm(container), 'indexer_error_logs', tracker.errorLogIds)).toEqual(
            expectedErrorLogs,
          )
        },
      )
    } finally {
      await cleanupFixtureTracker(container, tracker)
    }
  })

  test('setting OM_QUERY_INDEX_INDEXER_ERROR_LOGS_RETENTION_DAYS=0 disables pruning across both tenants and tenant-less rows', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const tracker = createFixtureTracker('disabled')
    const veryOld = new Date(Date.now() - 90 * DAY_MS)
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }

    try {
      const seedEm = getEm(container)
      const seededIds = [
        await insertErrorLog(seedEm, tracker, { ...tenantA, occurredAt: veryOld, message: 'opt-off A' }),
        await insertErrorLog(seedEm, tracker, { ...tenantB, occurredAt: veryOld, message: 'opt-off B' }),
        await insertErrorLog(seedEm, tracker, {
          tenantId: null,
          organizationId: null,
          occurredAt: veryOld,
          message: 'opt-off tenantless',
        }),
      ].sort()

      const queryIndexWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/query_index/workers/retention-prune',
      )

      await withEnvVars(
        { [INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]: '0' },
        async () => {
          const ctx = makeWorkerContext(container)
          await queryIndexWorker.default(makeWorkerJob({ module: QUERY_INDEX_MODULE_ID }), ctx)
          expect(await readExistingIds(getEm(container), 'indexer_error_logs', tracker.errorLogIds)).toEqual(seededIds)
        },
      )
    } finally {
      await cleanupFixtureTracker(container, tracker)
    }
  })

  test('bounded batching drains across coalesced continuation payloads and verifies occurred_at index', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const tracker = createFixtureTracker('batch')
    const oldAt = new Date(Date.now() - 45 * DAY_MS)
    const freshAt = new Date(Date.now() - 2 * DAY_MS)
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }

    try {
      const seedEm = getEm(container)

      const indexRows = await seedEm.execute<Array<{ indexname: string; indisvalid: boolean }>>(
        `select i.indexname, pg_idx.indisvalid
           from pg_indexes i
           join pg_class c on c.relname = i.indexname
           join pg_index pg_idx on pg_idx.indexrelid = c.oid
          where i.schemaname = current_schema()
            and i.tablename = ?
            and i.indexname = ?`,
        [INDEXER_ERROR_LOGS_TABLE, INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME],
      )
      expect(indexRows).toEqual([
        { indexname: INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME, indisvalid: true },
      ])

      await insertErrorLog(seedEm, tracker, { ...tenantA, occurredAt: oldAt, message: 'batch old 1' })
      await insertErrorLog(seedEm, tracker, { ...tenantA, occurredAt: oldAt, message: 'batch old 2' })
      await insertErrorLog(seedEm, tracker, { ...tenantB, occurredAt: oldAt, message: 'batch old 3' })
      await insertErrorLog(seedEm, tracker, { ...tenantB, occurredAt: oldAt, message: 'batch old 4' })
      await insertErrorLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        occurredAt: oldAt,
        message: 'batch old 5',
      })

      const keptFreshA = await insertErrorLog(seedEm, tracker, { ...tenantA, occurredAt: freshAt, message: 'batch fresh A' })
      const keptFreshTenantless = await insertErrorLog(seedEm, tracker, {
        tenantId: null,
        organizationId: null,
        occurredAt: freshAt,
        message: 'batch fresh tenantless',
      })

      const queryIndexWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/query_index/workers/retention-prune',
      )

      await withEnvVars(
        { [INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]: '30' },
        async () => {
          const ctx = makeWorkerContext(container)
          const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
          const continuationQueue = {
            enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
              queued.push({ payload, options })
            },
          }

          const first = await queryIndexWorker.handleQueryIndexRetentionPruneJob(
            makeWorkerJob({ module: QUERY_INDEX_MODULE_ID }),
            ctx,
            { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
          )
          expect(first?.hasMore).toBe(true)
          expect(first?.continuationQueued).toBe(true)
          expect(queued).toEqual([
            {
              payload: { module: QUERY_INDEX_MODULE_ID },
              options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${QUERY_INDEX_MODULE_ID}` } },
            },
          ])

          let rounds = 1
          while (queued.length > 0 && rounds < 25) {
            const next = queued.shift()!
            rounds += 1
            await queryIndexWorker.handleQueryIndexRetentionPruneJob(
              makeWorkerJob(next.payload),
              ctx,
              { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
            )
          }

          expect(queued).toHaveLength(0)
          expect(await readExistingIds(getEm(container), 'indexer_error_logs', tracker.errorLogIds)).toEqual(
            [keptFreshA, keptFreshTenantless].sort(),
          )
        },
      )
    } finally {
      await cleanupFixtureTracker(container, tracker)
    }
  })

  test('setup.seedDefaults registers system schedule for query_index and preserves administrator disabled state', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    test.skip(
      typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService'),
      'schedulerService is not registered in this app runtime',
    )

    const scheduleId = stableScheduleUuid(QUERY_INDEX_RETENTION_SCHEDULE_KEY)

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
      const queryIndexSetup = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/query_index/setup',
      )

      await queryIndexSetup.setup.seedDefaults?.({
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
        target_payload: { module: QUERY_INDEX_MODULE_ID },
        source_module: QUERY_INDEX_MODULE_ID,
      })

      // Simulate administrator disabling the schedule.
      await getEm(container).execute('update scheduled_jobs set is_enabled = false where id = ?', [scheduleId])

      await queryIndexSetup.setup.seedDefaults?.({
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
})
