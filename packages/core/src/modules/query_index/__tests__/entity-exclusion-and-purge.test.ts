/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import * as containerModule from '@open-mercato/shared/lib/di/container'
import * as dbRuntimeModule from '@open-mercato/shared/lib/db/runtime'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import { clearSearchTokenDictionaryCache } from '@open-mercato/shared/lib/search/dictionary'
import { getReservedSystemEntityTypes } from '@open-mercato/shared/lib/entities/system-entities'
import {
  DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES,
  getExcludedQueryIndexEntities,
  isQueryIndexEntityExcluded,
} from '../lib/entity-exclusions'
import { buildIndexDoc, reindexSearchTokensForRecord } from '../lib/indexer'
import { isTokenExcludedEntityType } from '../lib/search-tokens'
import { upsertIndexBatch } from '../lib/batch'
import { COVERAGE_ORG_PLACEHOLDER } from '../lib/coverage'
import * as backfillModule from '../lib/search-tokens-backfill'
import {
  purgeSearchTokens,
  SEARCH_TOKENS_DEFAULT_PURGE_BATCH,
  SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE,
} from '../lib/search-tokens-backfill'
import cliCommands from '../cli'
import coverageRefreshHandler from '../subscribers/coverage_refresh'

const mockUpsertIndexRow = jest.fn()
const mockReindexSearchTokensForRecord = jest.fn()
const mockMarkDeleted = jest.fn()
const mockRequiresQueryIndexRefreshLock = jest.fn(() => false)
const mockAcquireQueryIndexRefreshLock = jest.fn(async () => undefined)
const mockApplyCoverageAdjustments = jest.fn(async () => undefined)
const mockCreateCoverageAdjustments = jest.fn(() => [{ entityType: 'test', deltaBase: 1, deltaIndex: 0 }])
const mockIsReadProjectionAlwaysConsistent = jest.fn(() => false)
const mockLoadQueryIndexRowScope = jest.fn(async () => ({ kind: 'missing' as const }))
const mockResolveQueryIndexSourceMetadata = jest.fn(() => ({
  table: 'example_todos',
  organizationColumn: 'organization_id',
  tenantColumn: 'tenant_id',
  deletedAtColumn: 'deleted_at',
}))
const mockResolveQueryIndexRecordScope = jest.fn((input: any) => ({
  organizationId: input.payloadOrganizationId ?? null,
  tenantId: input.payloadTenantId ?? null,
}))

describe('query_index reserved-entity guards (buildIndexDoc, upsertIndexBatch, CLI)', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('skips reserved system entity types in buildIndexDoc without reading the source table', async () => {
    const selectFrom = jest.fn(() => {
      throw new Error('source table must not be queried for reserved system entities')
    })
    const em = { getKysely: () => ({ selectFrom }) } as unknown as EntityManager

    await expect(
      buildIndexDoc(em, { entityType: 'query_index:entity_index_job', recordId: 'rec-1' }),
    ).resolves.toBeNull()
    await expect(
      buildIndexDoc(em, { entityType: 'query_index:indexer_status_log', recordId: 'rec-2' }),
    ).resolves.toBeNull()
    expect(selectFrom).not.toHaveBeenCalled()
  })

  it('skips reserved system entity types in upsertIndexBatch without querying or writing', async () => {
    const db = {
      selectFrom: jest.fn(() => {
        throw new Error('batch must not query for reserved system entities')
      }),
      insertInto: jest.fn(() => {
        throw new Error('batch must not insert for reserved system entities')
      }),
    } as any

    const jobResult = await upsertIndexBatch(db, 'query_index:entity_index_job', [{ id: '1' }], {})
    const logResult = await upsertIndexBatch(db, 'query_index:indexer_status_log', [{ id: '2' }], {})

    expect(jobResult).toEqual({ attempted: 0, written: 0, failedRecordIds: [], searchTokenFailures: 0 })
    expect(logResult).toEqual({ attempted: 0, written: 0, failedRecordIds: [], searchTokenFailures: 0 })
    expect(db.selectFrom).not.toHaveBeenCalled()
    expect(db.insertInto).not.toHaveBeenCalled()
  })

  it('skips reserved system entity types in CLI rebuild and reindex before resolving a container', async () => {
    const createContainerSpy = jest.spyOn(containerModule, 'createRequestContainer')
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    const rebuildCmd = cliCommands.find((cmd) => cmd.command === 'rebuild')!
    const reindexCmd = cliCommands.find((cmd) => cmd.command === 'reindex')!

    await rebuildCmd.run(['--entity', 'query_index:entity_index_job'])
    await reindexCmd.run(['--entity', 'query_index:indexer_status_log'])

    expect(createContainerSpy).not.toHaveBeenCalled()
    expect(logSpy).toHaveBeenCalledWith('Skipping reserved system entity query_index:entity_index_job')
    expect(logSpy).toHaveBeenCalledWith('Skipping reserved system entity query_index:indexer_status_log')
  })

  it('deletes tokens instead of indexing when reindexSearchTokensForRecord is given a reserved system entity', async () => {
    const executed: string[] = []
    setSearchTokenStorageModeForTests('legacy_v1')
    try {
      const driver: Driver = {
        async init() {},
        async acquireConnection(): Promise<DatabaseConnection> {
          return {
            async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
              executed.push(compiled.sql)
              return { rows: [] }
            },
            async *streamQuery() {},
          }
        },
        async beginTransaction() {},
        async commitTransaction() {},
        async rollbackTransaction() {},
        async releaseConnection() {},
        async destroy() {},
      }
      const db = new Kysely<any>({
        dialect: {
          createAdapter: () => new PostgresAdapter(),
          createDriver: () => driver,
          createIntrospector: (kysely) => new PostgresIntrospector(kysely),
          createQueryCompiler: () => new PostgresQueryCompiler(),
        },
      })
      const em = { getKysely: () => db } as unknown as EntityManager

      await reindexSearchTokensForRecord(em, {
        entityType: 'query_index:entity_index_job',
        recordId: '00000000-0000-4000-8000-000000000001',
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: null,
        doc: { status: 'reindexing' },
      })

      expect(executed.some((statement) => statement.toLowerCase().includes('delete from "search_tokens"'))).toBe(true)
      expect(executed.some((statement) => statement.toLowerCase().includes('insert into "search_tokens"'))).toBe(false)
    } finally {
      setSearchTokenStorageModeForTests(null)
    }
  })
})

describe('query_index upsert_one & delete_one exclusion handling', () => {
  const originalBlocklist = process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST

  afterEach(() => {
    if (originalBlocklist === undefined) delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    else process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = originalBlocklist
    jest.resetModules()
    jest.clearAllMocks()
  })

  function loadSubscribers() {
    jest.resetModules()
    jest.doMock('../lib/indexer', () => ({
      acquireQueryIndexRefreshLock: (...args: unknown[]) => mockAcquireQueryIndexRefreshLock(...args),
      projectionWriteIdSelection: 'xmin',
      requiresQueryIndexRefreshLock: (...args: unknown[]) => mockRequiresQueryIndexRefreshLock(...args),
      upsertIndexRow: (...args: unknown[]) => mockUpsertIndexRow(...args),
      reindexSearchTokensForRecord: (...args: unknown[]) => mockReindexSearchTokensForRecord(...args),
      markDeleted: (...args: unknown[]) => mockMarkDeleted(...args),
    }))
    jest.doMock('../lib/coverage', () => ({
      applyCoverageAdjustments: (...args: unknown[]) => mockApplyCoverageAdjustments(...args),
      createCoverageAdjustments: (...args: unknown[]) => mockCreateCoverageAdjustments(...args),
    }))
    jest.doMock('../lib/subscriber-scope', () => ({
      loadQueryIndexRowScope: (...args: unknown[]) => mockLoadQueryIndexRowScope(...args),
      resolveQueryIndexSourceMetadata: (...args: unknown[]) => mockResolveQueryIndexSourceMetadata(...args),
      resolveQueryIndexRecordScope: (...args: unknown[]) => mockResolveQueryIndexRecordScope(...args),
    }))
    jest.doMock('@open-mercato/shared/lib/data/consistency', () => ({
      isReadProjectionAlwaysConsistent: () => mockIsReadProjectionAlwaysConsistent(),
    }))
    jest.doMock('@open-mercato/shared/lib/indexers/error-log', () => ({
      recordIndexerError: jest.fn(async () => undefined),
    }))
    const upsertOne = require('../subscribers/upsert_one').default as (payload: any, ctx: any) => Promise<void>
    const deleteOne = require('../subscribers/delete_one').default as (payload: any, ctx: any) => Promise<void>
    return { upsertOne, deleteOne }
  }

  function makeSubscriberContext() {
    const emitEvent = jest.fn(async () => undefined)
    const selectFrom = jest.fn(() => {
      throw new Error('base table coverage probe must not run for excluded entities')
    })
    const trx = { selectFrom }
    const db = {
      selectFrom,
      transaction: jest.fn(() => ({
        execute: jest.fn(async (run: (executor: typeof trx) => Promise<unknown>) => run(trx)),
      })),
    }
    const em = { getKysely: () => db }
    const sourceEm = { fork: jest.fn(() => em) }
    const ctx = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return sourceEm
        if (name === 'eventBus') return { emitEvent }
        throw new Error(`Unexpected token: ${name}`)
      }),
    }
    return { ctx, emitEvent, selectFrom }
  }

  it.each([
    { label: 'blocklisted entity (deferred)', entityType: 'example:blocked_item', blocklist: 'example:blocked_item', alwaysConsistent: false },
    { label: 'blocklisted entity (alwaysConsistent)', entityType: 'example:blocked_item', blocklist: 'example:blocked_item', alwaysConsistent: true },
    { label: 'reserved system entity (deferred)', entityType: 'query_index:entity_index_job', blocklist: '', alwaysConsistent: false },
    { label: 'reserved system entity (alwaysConsistent)', entityType: 'query_index:entity_index_job', blocklist: '', alwaysConsistent: true },
  ])('upsert_one skips coverage and downstream events while preserving stale cleanup for $label', async ({ entityType, blocklist, alwaysConsistent }) => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = blocklist
    mockIsReadProjectionAlwaysConsistent.mockReturnValue(alwaysConsistent)
    mockUpsertIndexRow.mockResolvedValue({ doc: null, existed: true, wasDeleted: false, created: false, revived: false })
    mockReindexSearchTokensForRecord.mockResolvedValue(undefined)

    const { upsertOne } = loadSubscribers()
    const { ctx, emitEvent } = makeSubscriberContext()

    await upsertOne(
      {
        entityType,
        recordId: 'rec-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        coverageDelayMs: 0,
        crudAction: 'created',
      },
      ctx,
    )

    expect(mockUpsertIndexRow).toHaveBeenCalledTimes(1)
    if (!alwaysConsistent) {
      expect(mockReindexSearchTokensForRecord).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ entityType, recordId: 'rec-1', doc: null }),
      )
    }
    expect(mockApplyCoverageAdjustments).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'blocklisted entity (deferred)', entityType: 'example:blocked_item', blocklist: 'example:blocked_item', alwaysConsistent: false },
    { label: 'blocklisted entity (alwaysConsistent)', entityType: 'example:blocked_item', blocklist: 'example:blocked_item', alwaysConsistent: true },
    { label: 'reserved system entity (deferred)', entityType: 'query_index:entity_index_job', blocklist: '', alwaysConsistent: false },
    { label: 'reserved system entity (alwaysConsistent)', entityType: 'query_index:entity_index_job', blocklist: '', alwaysConsistent: true },
  ])('delete_one skips coverage, base probe, and non-ack search.delete_record while preserving markDeleted for $label', async ({ entityType, blocklist, alwaysConsistent }) => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = blocklist
    mockIsReadProjectionAlwaysConsistent.mockReturnValue(alwaysConsistent)
    mockMarkDeleted.mockResolvedValue({ wasActive: true })

    const { deleteOne } = loadSubscribers()
    const { ctx, emitEvent, selectFrom } = makeSubscriberContext()

    await deleteOne(
      {
        entityType,
        recordId: 'rec-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        coverageDelayMs: 0,
      },
      ctx,
    )

    expect(mockMarkDeleted).toHaveBeenCalledTimes(1)
    expect(selectFrom).not.toHaveBeenCalled()
    expect(mockApplyCoverageAdjustments).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it.each([false, true])('delete_one preserves search.delete_record when propagateSearchDeleteFailure is true (alwaysConsistent=%s)', async (alwaysConsistent) => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = 'example:blocked_item'
    mockIsReadProjectionAlwaysConsistent.mockReturnValue(alwaysConsistent)
    mockMarkDeleted.mockResolvedValue({ wasActive: false })

    const { deleteOne } = loadSubscribers()
    const { ctx, emitEvent, selectFrom } = makeSubscriberContext()

    await deleteOne(
      {
        entityType: 'example:blocked_item',
        recordId: 'rec-erase',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        coverageDelayMs: 0,
        propagateSearchDeleteFailure: true,
      },
      ctx,
    )

    expect(mockMarkDeleted).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        entityType: 'example:blocked_item',
        recordId: 'rec-erase',
        purgeOrphanTokens: true,
      }),
    )
    expect(selectFrom).not.toHaveBeenCalled()
    expect(mockApplyCoverageAdjustments).not.toHaveBeenCalled()
    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(emitEvent).toHaveBeenCalledWith(
      'search.delete_record',
      {
        entityId: 'example:blocked_item',
        recordId: 'rec-erase',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        requireAcknowledgement: true,
      },
      { rethrowHandlerErrors: true, tenantId: null, organizationId: null },
    )
  })
})

describe('purgeSearchTokens helper & search-tokens:purge CLI', () => {
  const TENANT_ID = '11111111-1111-4111-8111-111111111111'
  const ORG_ID = '22222222-2222-4222-8222-222222222222'
  const originalBlocklist = process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST

  afterEach(() => {
    setSearchTokenStorageModeForTests(null)
    clearSearchTokenDictionaryCache()
    process.exitCode = undefined
    if (originalBlocklist === undefined) delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    else process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = originalBlocklist
    jest.restoreAllMocks()
  })

  function createFakePurgeDb(handlers: {
    dictionary?: Record<string, number>
    deleteBatches?: Record<string, number[]>
    counts?: Record<string, number>
  }) {
    const statements: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const remainingBatches: Record<string, number[]> = {}
    for (const [table, counts] of Object.entries(handlers.deleteBatches ?? {})) {
      remainingBatches[table] = [...counts]
    }
    const driver: Driver = {
      async init() {},
      async acquireConnection(): Promise<DatabaseConnection> {
        return {
          async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
            statements.push({ sql: compiled.sql, parameters: compiled.parameters })
            const lower = compiled.sql.toLowerCase()
            if (lower.includes('from "search_token_entity_types"')) {
              const name = String(compiled.parameters[0] ?? '')
              const id = handlers.dictionary?.[name]
              return { rows: (id != null ? [{ id, name }] : []) as R[] }
            }
            if (lower.startsWith('select count(*) as "count" from ')) {
              const match = /from "([^"]+)"/.exec(lower)
              const table = match?.[1] ?? ''
              return { rows: [{ count: String(handlers.counts?.[table] ?? 0) }] as R[] }
            }
            if (lower.startsWith('delete from ')) {
              const match = /delete from "([^"]+)"/.exec(lower)
              const table = match?.[1] ?? ''
              const next = remainingBatches[table]?.shift() ?? 0
              return { rows: [], numAffectedRows: BigInt(next) }
            }
            return { rows: [] }
          },
          async *streamQuery() {},
        }
      },
      async beginTransaction() {},
      async commitTransaction() {},
      async rollbackTransaction() {},
      async releaseConnection() {},
      async destroy() {},
    }
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const em = { getKysely: () => db } as unknown as EntityManager
    return { em, statements }
  }

  it('batch-deletes search_tokens by dictionary id and optionally clears entity_indexes + entity_index_coverage in compact_v2 mode', async () => {
    setSearchTokenStorageModeForTests('compact_v2')
    const { em, statements } = createFakePurgeDb({
      dictionary: { 'messages:message': 42 },
      deleteBatches: {
        search_tokens: [500, 500, 120, 0],
        entity_indexes: [200, 0],
        entity_index_coverage: [2],
      },
    })

    const result = await purgeSearchTokens(em, {
      entityTypes: ['messages:message', 'unknown:entity'],
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      includeIndex: true,
      batchSize: 500,
    })

    expect(result.storageMode).toBe('compact_v2')
    expect(result.dryRun).toBe(false)
    expect(result.totalTokensDeleted).toBe(1120)
    expect(result.totalIndexRowsDeleted).toBe(200)
    expect(result.totalCoverageRowsDeleted).toBe(2)
    expect(result.entities).toHaveLength(2)
    expect(result.entities[0]).toMatchObject({
      entityType: 'messages:message',
      dictionaryEntityTypeId: 42,
      tokensDeleted: 1120,
      indexRowsDeleted: 200,
      coverageRowsDeleted: 2,
      batches: 4,
    })
    expect(result.entities[1]).toMatchObject({
      entityType: 'unknown:entity',
      dictionaryEntityTypeId: null,
      tokensDeleted: 0,
    })

    const tokenDeletes = statements.filter((statement) => statement.sql.toLowerCase().startsWith('delete from "search_tokens"'))
    expect(tokenDeletes).toHaveLength(4)
    expect(tokenDeletes[0]?.sql.toLowerCase()).toContain('ctid in (select ctid from "search_tokens"')
    expect(tokenDeletes[0]?.parameters).toEqual([42, TENANT_ID, ORG_ID, 500])

    const indexDeletes = statements.filter((statement) => statement.sql.toLowerCase().startsWith('delete from "entity_indexes"'))
    expect(indexDeletes[0]?.sql.toLowerCase()).toContain('ctid in (select ctid from "entity_indexes"')
    expect(indexDeletes[0]?.parameters).toEqual(['messages:message', TENANT_ID, ORG_ID, 500])

    const coverageDeletes = statements.filter((statement) => statement.sql.toLowerCase().startsWith('delete from "entity_index_coverage"'))
    expect(coverageDeletes[0]?.parameters).toEqual(['messages:message', TENANT_ID, ORG_ID])
  })

  it('matches both null and placeholder organization_id on entity_index_coverage when organizationId is null', async () => {
    setSearchTokenStorageModeForTests('compact_v2')
    const { em, statements } = createFakePurgeDb({
      dictionary: { 'messages:message': 7 },
      deleteBatches: {
        search_tokens: [0],
        entity_indexes: [0],
        entity_index_coverage: [1],
      },
    })

    await purgeSearchTokens(em, {
      entityTypes: ['messages:message'],
      tenantId: null,
      organizationId: null,
      includeIndex: true,
    })

    const coverageDelete = statements.find((statement) => statement.sql.toLowerCase().startsWith('delete from "entity_index_coverage"'))
    expect(coverageDelete?.sql.toLowerCase()).toContain('tenant_id" is null')
    expect(coverageDelete?.sql.toLowerCase()).toContain('organization_id" is null')
    expect(coverageDelete?.parameters).toContain(COVERAGE_ORG_PLACEHOLDER)
  })

  it('counts without deleting in dry-run mode and handles legacy_v1_with_shadow tables', async () => {
    setSearchTokenStorageModeForTests('legacy_v1_with_shadow')
    const { em, statements } = createFakePurgeDb({
      dictionary: { 'messages:message': 9 },
      counts: {
        search_tokens: 1500,
        search_tokens_v2: 900,
        entity_indexes: 300,
        entity_index_coverage: 3,
      },
    })

    const result = await purgeSearchTokens(em, {
      entityTypes: ['messages:message'],
      allTenants: true,
      includeIndex: true,
      dryRun: true,
    })

    expect(result.dryRun).toBe(true)
    expect(result.totalTokensMatched).toBe(1500)
    expect(result.totalTokensDeleted).toBe(0)
    expect(result.totalShadowTokensMatched).toBe(900)
    expect(result.totalShadowTokensDeleted).toBe(0)
    expect(result.totalIndexRowsMatched).toBe(300)
    expect(result.totalIndexRowsDeleted).toBe(0)
    expect(result.totalCoverageRowsMatched).toBe(3)
    expect(result.totalCoverageRowsDeleted).toBe(0)
    expect(statements.some((statement) => statement.sql.toLowerCase().startsWith('delete from'))).toBe(false)
  })

  it('CLI search-tokens:purge resolves --excluded from built-in defaults plus OM_QUERY_INDEX_ENTITY_BLOCKLIST and reserved query_index:* types and prints VACUUM guidance', async () => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = 'messages:message, -customers:customer_interaction'
    const fakeEm = {} as EntityManager
    const dispose = jest.fn(async () => undefined)
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return fakeEm
        throw new Error(`Unexpected token: ${token}`)
      },
      dispose,
    } as any)
    const purgeSpy = jest.spyOn(backfillModule, 'purgeSearchTokens').mockResolvedValue({
      storageMode: 'compact_v2',
      dryRun: false,
      includeIndex: true,
      batchSize: 2500,
      entities: [],
      totalTokensMatched: 100,
      totalTokensDeleted: 100,
      totalShadowTokensMatched: 0,
      totalShadowTokensDeleted: 0,
      totalIndexRowsMatched: 10,
      totalIndexRowsDeleted: 10,
      totalCoverageRowsMatched: 1,
      totalCoverageRowsDeleted: 1,
    })
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    const purgeCmd = cliCommands.find((cmd) => cmd.command === 'search-tokens:purge')!
    await purgeCmd.run([
      '--excluded',
      '--tenant', TENANT_ID,
      '--org', ORG_ID,
      '--include-index',
      '--batch', '2500',
    ])

    const expectedReserved = getReservedSystemEntityTypes().filter((id) => id.startsWith('query_index:'))
    const expectedDefaults = Array.from(DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES).filter(
      (id) => id !== 'customers:customer_interaction',
    )
    expect(purgeSpy).toHaveBeenCalledWith(fakeEm, {
      entityTypes: expect.arrayContaining(['messages:message', ...expectedDefaults, ...expectedReserved]),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      includeIndex: true,
      batchSize: 2500,
      dryRun: false,
    })
    const passedEntityTypes = purgeSpy.mock.calls[0]?.[1]?.entityTypes ?? []
    expect(passedEntityTypes).not.toContain('customers:customer_interaction')
    expect(logSpy).toHaveBeenCalledWith(SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE)
    expect(SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE).toContain('VACUUM FULL')
    expect(SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE).toContain('VACUUM')
    expect(SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE).toContain('ANALYZE')
    expect(SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE).toContain('relallvisible')
    expect(SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE).toContain('search_tokens_covering_lookup_idx')
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('CLI search-tokens:purge --excluded picks up all 34 built-in defaults automatically when env is unset', async () => {
    delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    const fakeEm = {} as EntityManager
    const dispose = jest.fn(async () => undefined)
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return fakeEm
        throw new Error(`Unexpected token: ${token}`)
      },
      dispose,
    } as any)
    const purgeSpy = jest.spyOn(backfillModule, 'purgeSearchTokens').mockResolvedValue({
      storageMode: 'compact_v2',
      dryRun: false,
      includeIndex: true,
      batchSize: SEARCH_TOKENS_DEFAULT_PURGE_BATCH,
      entities: [],
      totalTokensMatched: 0,
      totalTokensDeleted: 0,
      totalShadowTokensMatched: 0,
      totalShadowTokensDeleted: 0,
      totalIndexRowsMatched: 0,
      totalIndexRowsDeleted: 0,
      totalCoverageRowsMatched: 0,
      totalCoverageRowsDeleted: 0,
    })
    jest.spyOn(console, 'log').mockImplementation(() => {})

    const purgeCmd = cliCommands.find((cmd) => cmd.command === 'search-tokens:purge')!
    await purgeCmd.run(['--excluded', '--tenant', TENANT_ID, '--include-index'])

    const expectedReserved = getReservedSystemEntityTypes().filter((id) => id.startsWith('query_index:'))
    expect(purgeSpy).toHaveBeenCalledWith(fakeEm, {
      entityTypes: expect.arrayContaining([
        ...Array.from(DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES),
        ...expectedReserved,
      ]),
      tenantId: TENANT_ID,
      organizationId: undefined,
      includeIndex: true,
      batchSize: SEARCH_TOKENS_DEFAULT_PURGE_BATCH,
      dryRun: false,
    })
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('CLI search-tokens:purge supports --entity with default batch size and --dry-run, and rejects invalid arguments', async () => {
    const fakeEm = {} as EntityManager
    const dispose = jest.fn(async () => undefined)
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue({
      resolve: () => fakeEm,
      dispose,
    } as any)
    const purgeSpy = jest.spyOn(backfillModule, 'purgeSearchTokens').mockResolvedValue({
      storageMode: 'compact_v2',
      dryRun: true,
      includeIndex: false,
      batchSize: SEARCH_TOKENS_DEFAULT_PURGE_BATCH,
      entities: [],
      totalTokensMatched: 42,
      totalTokensDeleted: 0,
      totalShadowTokensMatched: 0,
      totalShadowTokensDeleted: 0,
      totalIndexRowsMatched: 0,
      totalIndexRowsDeleted: 0,
      totalCoverageRowsMatched: 0,
      totalCoverageRowsDeleted: 0,
    })
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

    const purgeCmd = cliCommands.find((cmd) => cmd.command === 'search-tokens:purge')!

    // Valid --entity --tenant --dry-run
    await purgeCmd.run(['--entity', 'messages:message', '--tenant', TENANT_ID, '--dry-run'])
    expect(purgeSpy).toHaveBeenCalledWith(fakeEm, {
      entityTypes: ['messages:message'],
      tenantId: TENANT_ID,
      organizationId: undefined,
      includeIndex: false,
      batchSize: SEARCH_TOKENS_DEFAULT_PURGE_BATCH,
      dryRun: true,
    })
    expect(logSpy).toHaveBeenCalledWith(SEARCH_TOKENS_PURGE_VACUUM_GUIDANCE)
    expect(process.exitCode).toBeUndefined()

    // Valid deliberate global purge via --all-tenants
    purgeSpy.mockClear()
    await purgeCmd.run(['--entity', 'messages:message', '--all-tenants', '--dry-run'])
    expect(purgeSpy).toHaveBeenCalledWith(fakeEm, {
      entityTypes: ['messages:message'],
      tenantId: undefined,
      allTenants: true,
      organizationId: undefined,
      includeIndex: false,
      batchSize: SEARCH_TOKENS_DEFAULT_PURGE_BATCH,
      dryRun: true,
    })
    expect(process.exitCode).toBeUndefined()

    // Regression: omitting --tenant without --all-tenants must never trigger an unscoped purge
    purgeSpy.mockClear()
    process.exitCode = undefined
    await purgeCmd.run(['--entity', 'messages:message'])
    expect(purgeSpy).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)

    // Regression: omitting --tenant with --excluded must also fail closed
    purgeSpy.mockClear()
    process.exitCode = undefined
    await purgeCmd.run(['--excluded'])
    expect(purgeSpy).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)

    // Invalid: combining --all-tenants with --tenant
    purgeSpy.mockClear()
    process.exitCode = undefined
    await purgeCmd.run(['--entity', 'messages:message', '--all-tenants', '--tenant', TENANT_ID])
    expect(purgeSpy).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)

    // Invalid: neither --entity nor --excluded
    purgeSpy.mockClear()
    process.exitCode = undefined
    await purgeCmd.run([])
    expect(purgeSpy).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)

    // Invalid: both --entity and --excluded
    process.exitCode = undefined
    await purgeCmd.run(['--entity', 'messages:message', '--excluded', '--tenant', TENANT_ID])
    expect(purgeSpy).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)

    // Invalid: malformed --tenant UUID
    process.exitCode = undefined
    await purgeCmd.run(['--entity', 'messages:message', '--tenant', 'not-a-uuid'])
    expect(purgeSpy).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)

    // Invalid: non-positive --batch
    process.exitCode = undefined
    await purgeCmd.run(['--entity', 'messages:message', '--tenant', TENANT_ID, '--batch', '0'])
    expect(purgeSpy).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)

    // Maintenance-only guard: refuse --all-tenants outside maintenance context when database runtime is enabled
    purgeSpy.mockClear()
    process.exitCode = undefined
    jest.spyOn(dbRuntimeModule, 'isDatabaseRuntimeEnabled').mockReturnValue(true)
    jest.spyOn(dbRuntimeModule, 'currentDatabaseExecutionContext').mockReturnValue({
      kind: 'tenant',
      tenantId: TENANT_ID,
      source: 'cli',
      operation: 'query_index:search-tokens:purge',
    })
    await purgeCmd.run(['--entity', 'messages:message', '--all-tenants'])
    expect(purgeSpy).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)

    expect(errorSpy).toHaveBeenCalled()
  })

  it('rejects direct purgeSearchTokens calls without explicit tenantId or allTenants, and enforces maintenance context for global purges', async () => {
    setSearchTokenStorageModeForTests('compact_v2')
    const { em, statements } = createFakePurgeDb({
      dictionary: { 'messages:message': 7 },
    })

    await expect(
      purgeSearchTokens(em, {
        entityTypes: ['messages:message'],
      }),
    ).rejects.toThrow(/requires an explicit tenantId/i)
    expect(statements).toHaveLength(0)

    await expect(
      purgeSearchTokens(em, {
        entityTypes: ['messages:message'],
        tenantId: TENANT_ID,
        allTenants: true,
      }),
    ).rejects.toThrow(/cannot combine allTenants with tenantId/i)

    jest.spyOn(dbRuntimeModule, 'isDatabaseRuntimeEnabled').mockReturnValue(true)
    jest.spyOn(dbRuntimeModule, 'currentDatabaseExecutionContext').mockReturnValue({
      kind: 'tenant',
      tenantId: TENANT_ID,
      source: 'cli',
      operation: 'query_index:search-tokens:purge',
    })
    await expect(
      purgeSearchTokens(em, {
        entityTypes: ['messages:message'],
        allTenants: true,
      }),
    ).rejects.toThrow(/classified maintenance context/i)
    expect(statements).toHaveLength(0)
  })
})

describe('query_index coverage_refresh subscriber exclusion & reserved-entity guards', () => {
  const originalBlocklist = process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST

  afterEach(() => {
    if (originalBlocklist === undefined) delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    else process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = originalBlocklist
    jest.restoreAllMocks()
  })

  it('skips coverage refresh for blocklisted and reserved system entities without resolving em', async () => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = 'customers:customer_comment'
    const resolve = jest.fn(() => {
      throw new Error('em must not be resolved for excluded or reserved entities')
    })

    await coverageRefreshHandler(
      { entityType: 'customers:customer_comment', tenantId: '11111111-1111-4111-8111-111111111111', organizationId: null, delayMs: 0 },
      { resolve },
    )
    await coverageRefreshHandler(
      { entityType: 'query_index:entity_index_row', tenantId: null, organizationId: null, delayMs: 0 },
      { resolve },
    )

    expect(resolve).not.toHaveBeenCalled()
  })
})

describe('DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES & additive OM_QUERY_INDEX_ENTITY_BLOCKLIST', () => {
  const originalBlocklist = process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST

  const EXPECTED_DEFAULTS = [
    // CRM (7)
    'customers:customer_deal_company_link',
    'customers:customer_deal_person_link',
    'customers:customer_deal_stage_transition',
    'customers:customer_interaction',
    'customers:customer_label_assignment',
    'customers:customer_person_company_link',
    'customers:customer_tag_assignment',
    // Catalog / Sales / Resources append-only history & M:N join tables (6)
    'catalog:catalog_price_history_entry',
    'catalog:catalog_product_category_assignment',
    'catalog:catalog_product_tag_assignment',
    'catalog:catalog_product_variant_relation',
    'resources:resources_resource_tag_assignment',
    'sales:sales_document_tag_assignment',
    // Audit, operational logs, webhooks, tokens, scheduler executions, sync cursors (21)
    'ai_assistant:ai_agent_run_step',
    'ai_assistant:ai_agent_run_tool_call',
    'ai_assistant:ai_token_usage_event',
    'audit_logs:access_log',
    'audit_logs:action_log',
    'business_rules:rule_execution_log',
    'communication_channels:channel_ingest_dead_letter',
    'communication_channels:external_conversation',
    'communication_channels:external_message',
    'communication_channels:message_channel_link',
    'communication_channels:system_email_delivery',
    'data_sync:sync_cursor',
    'data_sync:sync_mapping',
    'integrations:integration_log',
    'integrations:sync_external_id_mapping',
    'messages:message_access_token',
    'payment_gateways:webhook_processed_event',
    'scheduler:scheduled_job_execution',
    'scheduler:scheduled_job_occurrence',
    'shipping_carriers:carrier_webhook_processed_event',
    'workflows:workflow_event',
  ]

  afterEach(() => {
    if (originalBlocklist === undefined) delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    else process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = originalBlocklist
  })

  it('exports the exact 34 verified default excluded entity types', () => {
    expect(DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES.size).toBe(34)
    expect(Array.from(DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES).sort()).toEqual([...EXPECTED_DEFAULTS].sort())
  })

  it.each([
    ['unset', undefined],
    ['empty string', ''],
    ['whitespace-only', '   ,  '],
  ])('excludes all 34 default entities and allows ordinary entities when env is %s', (_label, value) => {
    if (value === undefined) delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    else process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = value

    for (const entityType of EXPECTED_DEFAULTS) {
      expect(isQueryIndexEntityExcluded(entityType)).toBe(true)
    }
    for (const ordinary of [
      'customers:customer_entity',
      'customers:customer_person_profile',
      'customers:customer_deal',
      'customers:customer_comment',
      'sales:sales_order',
      'catalog:catalog_product',
    ]) {
      expect(isQueryIndexEntityExcluded(ordinary)).toBe(false)
    }
    expect(getExcludedQueryIndexEntities().sort()).toEqual([...EXPECTED_DEFAULTS].sort())
  })

  it('treats plain env entries as additive on top of defaults', () => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = 'custom:extra, other:table'

    for (const entityType of EXPECTED_DEFAULTS) {
      expect(isQueryIndexEntityExcluded(entityType)).toBe(true)
    }
    expect(isQueryIndexEntityExcluded('custom:extra')).toBe(true)
    expect(isQueryIndexEntityExcluded('other:table')).toBe(true)
    expect(isQueryIndexEntityExcluded('customers:customer_entity')).toBe(false)
    expect(getExcludedQueryIndexEntities()).toHaveLength(36)
  })

  it('supports -module:entity opt-outs alongside additive entries', () => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = '-customers:customer_interaction, custom:extra'

    expect(isQueryIndexEntityExcluded('customers:customer_interaction')).toBe(false)
    expect(isQueryIndexEntityExcluded('custom:extra')).toBe(true)
    for (const entityType of EXPECTED_DEFAULTS) {
      if (entityType === 'customers:customer_interaction') continue
      expect(isQueryIndexEntityExcluded(entityType)).toBe(true)
    }
    expect(getExcludedQueryIndexEntities()).toHaveLength(34)
  })

  it('excludes catalog:catalog_price_history_entry by default and allows opting back in via -catalog:catalog_price_history_entry', () => {
    delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    expect(isQueryIndexEntityExcluded('catalog:catalog_price_history_entry')).toBe(true)
    expect(isTokenExcludedEntityType('catalog:catalog_price_history_entry')).toBe(true)

    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = '-catalog:catalog_price_history_entry'
    expect(isQueryIndexEntityExcluded('catalog:catalog_price_history_entry')).toBe(false)
    expect(isTokenExcludedEntityType('catalog:catalog_price_history_entry')).toBe(false)
    expect(isQueryIndexEntityExcluded('catalog:catalog_product_category_assignment')).toBe(true)
    expect(getExcludedQueryIndexEntities()).toHaveLength(33)
  })

  it('handles whitespace after dash, bare dashes, and deterministic left-to-right precedence', () => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = ' - , - customers:customer_interaction , , '
    expect(isQueryIndexEntityExcluded('customers:customer_interaction')).toBe(false)
    expect(isQueryIndexEntityExcluded('audit_logs:action_log')).toBe(true)

    // Left-to-right: opt-out followed by re-add → excluded (last entry wins)
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = '-customers:customer_interaction, customers:customer_interaction'
    expect(isQueryIndexEntityExcluded('customers:customer_interaction')).toBe(true)

    // Left-to-right: add followed by opt-out → not excluded (last entry wins)
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = 'custom:extra, -custom:extra'
    expect(isQueryIndexEntityExcluded('custom:extra')).toBe(false)

    // Left-to-right: opt-out followed by add for non-default → excluded (last entry wins)
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = '-custom:extra, custom:extra'
    expect(isQueryIndexEntityExcluded('custom:extra')).toBe(true)
  })

  it('invalidates the env cache cleanly whenever OM_QUERY_INDEX_ENTITY_BLOCKLIST changes', () => {
    delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    expect(isQueryIndexEntityExcluded('customers:customer_interaction')).toBe(true)
    expect(isQueryIndexEntityExcluded('custom:dynamic')).toBe(false)

    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = '-customers:customer_interaction,custom:dynamic'
    expect(isQueryIndexEntityExcluded('customers:customer_interaction')).toBe(false)
    expect(isQueryIndexEntityExcluded('custom:dynamic')).toBe(true)

    delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
    expect(isQueryIndexEntityExcluded('customers:customer_interaction')).toBe(true)
    expect(isQueryIndexEntityExcluded('custom:dynamic')).toBe(false)
  })

  it('does not allow opting back into reserved system entities via -entity syntax', async () => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = '-query_index:entity_index_job'
    const selectFrom = jest.fn(() => {
      throw new Error('source table must not be queried for reserved system entities')
    })
    const em = { getKysely: () => ({ selectFrom }) } as unknown as EntityManager

    expect(isTokenExcludedEntityType('query_index:entity_index_job')).toBe(true)
    await expect(
      buildIndexDoc(em, { entityType: 'query_index:entity_index_job', recordId: 'rec-1' }),
    ).resolves.toBeNull()
    expect(selectFrom).not.toHaveBeenCalled()
  })

  it('unconditionally excludes communication_channels secondary-copy entities from search_tokens even if opted out of query_index blocklist', () => {
    process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = [
      '-communication_channels:external_conversation',
      '-communication_channels:external_message',
      '-communication_channels:message_channel_link',
    ].join(',')

    expect(isQueryIndexEntityExcluded('communication_channels:external_conversation')).toBe(false)
    expect(isQueryIndexEntityExcluded('communication_channels:external_message')).toBe(false)
    expect(isQueryIndexEntityExcluded('communication_channels:message_channel_link')).toBe(false)

    expect(isTokenExcludedEntityType('communication_channels:external_conversation')).toBe(true)
    expect(isTokenExcludedEntityType('communication_channels:external_message')).toBe(true)
    expect(isTokenExcludedEntityType('communication_channels:message_channel_link')).toBe(true)
  })
})
