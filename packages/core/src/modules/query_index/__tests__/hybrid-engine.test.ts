import type { EntityManager } from '@mikro-orm/postgresql'
import { withRequireWriteDek } from '@open-mercato/shared/lib/testing/encryptionServiceDouble'
import { expressionBuilder, type OperationNode } from 'kysely'
import { createCaptureDb } from '@open-mercato/shared/lib/testing/captureKysely'
import { HybridQueryEngine, coerceSortDirection, clearBaseColumnsCache, clearBaseTableExistsCache } from '../../query_index/lib/engine'
import { ensureColumns, serializeExport } from '@open-mercato/shared/lib/crud/exporters'
import { BasicQueryEngine, clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import { queryExportContinuation, registerExportContinuation } from '@open-mercato/shared/lib/query/export-continuation'
import { SortDir, type Filter } from '@open-mercato/shared/lib/query/types'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { clearSearchTokenDictionaryCache } from '@open-mercato/shared/lib/search/dictionary'
import { resolveEntitySearchFieldPolicy } from '@open-mercato/shared/lib/search/fieldPolicy'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import { DECRYPT_REFUSAL_LOG_MESSAGE } from '@open-mercato/shared/lib/encryption/decryptScope'
import { encryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { registerSyncSubscribers, type SyncSubscriberEntry } from '@open-mercato/shared/lib/crud/sync-subscriber-store'
import type { QueryResult } from '@open-mercato/shared/lib/query/types'
import { runWithSealedReadsKept, type TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { sortRowsInMemory } from '@open-mercato/shared/lib/query/encrypted-sort'
import * as customFieldKinds from '@open-mercato/shared/lib/custom-fields/kinds'
import { registerTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createMemoryStrategy, type CacheStrategy } from '@open-mercato/cache'
import { invalidateDefinitionsCache } from '@open-mercato/core/modules/entities/api/definitions.cache'
import { getSearchModuleConfigs, registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import { clearSearchFieldPolicyCache } from '@open-mercato/shared/lib/search/fieldPolicy'
import phoneCallsSearchConfig from '../../phone_calls/search'

// The token-presence, base-table-existence and column answers are cached process-wide (TTL); without
// clearing them, probe-count assertions would observe hits from earlier tests in this file.
beforeEach(() => {
  clearSearchTokenPresenceCache()
  clearSearchTokenDictionaryCache()
  setSearchTokenStorageModeForTests('legacy_v1')
  clearSearchFieldPolicyCache()
  clearBaseTableExistsCache()
  clearBaseColumnsCache()
})

afterAll(() => {
  setSearchTokenStorageModeForTests(null)
})

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const mockLogger = jest.requireMock('@open-mercato/shared/lib/logger').createLogger('test') as {
  debug: jest.Mock
  info: jest.Mock
  warn: jest.Mock
  error: jest.Mock
}


type KyselyMockConfig = {
  baseTable: string
  hasIndexAny: boolean
  baseCount: number
  indexCount: number
  coverageRefreshedAt?: Date | string | null
  customFieldKeys?: Record<string, string[]>
  /** Declared `kind` per custom-field key, for kind-aware sort tests (#5674). */
  customFieldKinds?: Record<string, string>
  /**
   * Overrides `customFieldKeys` when a test needs full `custom_field_defs` rows —
   * `kind`, `organization_id`, `tenant_id` — rather than just key names, e.g. to
   * exercise the per-row scope-precedence kind resolution (issue #5968).
   */
  customFieldDefs?: Array<Record<string, unknown>>
  rows?: Record<string, Array<Record<string, unknown>>>
  /** If provided, returned for information_schema.columns lookups. */
  columns?: Array<{ table_name: string; column_name: string; data_type?: string }>
}

type ChainLog = {
  table: string
  alias?: string
  fromSubquery?: ChainLog
  selects: any[]
  wheres: any[]
  joins: Array<{ kind: 'left' | 'inner'; table: string }>
  orderBys: any[]
  groupBys: any[]
  havings: any[]
  limit: number | null
  offset: number | null
}

type MutationLog = {
  kind: 'insert' | 'update' | 'delete'
  table: string
}

const DEFAULT_CF_KEYS: Record<string, string[]> = {
  'example:todo': ['priority'],
  'customers:customer_entity': ['sector'],
  'customers:customer_person_profile': ['birthday'],
  'customers:customer_company_profile': ['industry'],
}

/**
 * Pure Kysely test double for HybridQueryEngine. Returns pre-configured rows per
 * `selectFrom(table)` and accumulates every chain operation in `_chains` so
 * behavioural assertions can peek at the compiled shape when needed.
 */
function createFakeKysely(config: KyselyMockConfig) {
  const chains: ChainLog[] = []
  const mutations: MutationLog[] = []
  const customFieldKeys = config.customFieldKeys ?? DEFAULT_CF_KEYS

  const makeChain = (rawSource: any): any => {
    const isSubquery = Boolean(rawSource && typeof rawSource === 'object' && rawSource._log)
    const fromSubquery: ChainLog | undefined = isSubquery ? rawSource._log : undefined
    const table = isSubquery
      ? String(rawSource._alias ?? fromSubquery?.table ?? '')
      : String(rawSource).split(/\s+as\s+/i)[0].trim()
    const log: ChainLog = {
      table,
      ...(isSubquery && rawSource._alias ? { alias: String(rawSource._alias) } : {}),
      ...(fromSubquery ? { fromSubquery } : {}),
      selects: [], wheres: [], joins: [],
      orderBys: [], groupBys: [], havings: [],
      limit: null, offset: null,
    }
    chains.push(log)

    const chain: any = {
      _log: log,
      select: (...cols: any[]) => { log.selects.push(...cols); return chain },
      selectAll: (alias?: any) => { log.selects.push(alias ? `${String(alias)}.*` : '*'); return chain },
      distinct: () => chain,
      where: (...args: any[]) => {
        // Capture just the raw args (Kysely expression callbacks are opaque).
        log.wheres.push(args)
        return chain
      },
      whereRef: (...args: unknown[]) => {
        log.wheres.push(args)
        return chain
      },
      orderBy: (...args: any[]) => { log.orderBys.push(args); return chain },
      groupBy: (...cols: any[]) => { log.groupBys.push(...cols); return chain },
      having: (...args: any[]) => { log.havings.push(args); return chain },
      limit: (n: number) => { log.limit = n; return chain },
      offset: (n: number) => { log.offset = n; return chain },
      leftJoin: (target: any, _on: any) => {
        const name = typeof target === 'string' ? target.split(/\s+as\s+/i).pop()!.trim() : String(target)
        log.joins.push({ kind: 'left', table: name })
        return chain
      },
      innerJoin: (target: any, _on: any) => {
        const name = typeof target === 'string' ? target.split(/\s+as\s+/i).pop()!.trim() : String(target)
        log.joins.push({ kind: 'inner', table: name })
        return chain
      },
      as: (alias: string) => ({ ...chain, alias, _alias: alias, _log: log }),
      compile: () => ({ sql: `/* ${table} */`, parameters: [] }),

      executeTakeFirst: async () => resolveFirstRow(table, log, config, customFieldKeys),
      execute: async () => resolveRows(table, log, config, customFieldKeys),
    }
    return chain
  }

  const makeMutatingChain = (kind: 'insert' | 'update' | 'delete', rawTable: string): any => {
    const table = rawTable.split(/\s+as\s+/i)[0].trim()
    mutations.push({ kind, table })
    const chain: any = {
      values: () => chain,
      set: () => chain,
      where: () => chain,
      onConflict: () => chain,
      returning: () => chain,
      execute: async () => (kind === 'insert' ? [{ id: 'mock' }] : []),
      executeTakeFirst: async () => (kind === 'insert'
        ? { id: 'mock', numInsertedOrUpdatedRows: 1 }
        : { numUpdatedRows: 0, numDeletedRows: 0 }),
    }
    return chain
  }

  const db: any = {
    _chains: chains,
    _mutations: mutations,
    selectFrom: (table: any) => makeChain(table),
    insertInto: (table: any) => makeMutatingChain('insert', String(table)),
    updateTable: (table: any) => makeMutatingChain('update', String(table)),
    deleteFrom: (table: any) => makeMutatingChain('delete', String(table)),
    transaction: () => ({ execute: async (fn: any) => fn(db) }),
  }
  return db
}

function resolveFirstRow(
  table: string,
  log: ChainLog,
  config: KyselyMockConfig,
  customFieldKeys: Record<string, string[]>,
): any {
  if (table === 'information_schema.tables') {
    const lookingFor = log.wheres
      .flatMap((entry: any[]) => entry)
      .find((arg: any) => typeof arg === 'string')
    // Any table_name lookup is satisfied if it matches baseTable or is our service table.
    return lookingFor ? { one: 1 } : undefined
  }
  if (table === 'information_schema.columns') {
    // Collect column/table names from the captured wheres to match the requested pair.
    const args = log.wheres.flatMap((entry: any[]) => entry)
    const tableName = args[args.indexOf('table_name') + 2] as string | undefined
    const columnName = args[args.indexOf('column_name') + 2] as string | undefined
    if (config.columns && tableName && columnName) {
      const match = config.columns.find(
        (col) => col.table_name === tableName && col.column_name === columnName,
      )
      return match ? (log.selects.includes('data_type') ? { data_type: match.data_type ?? 'text' } : { one: 1 }) : undefined
    }
    // Default: report that common columns exist so scope filters can apply.
    if (columnName === 'organization_id' || columnName === 'tenant_id' || columnName === 'deleted_at' || columnName === 'id') {
      return { one: 1 }
    }
    return undefined
  }
  if (table === 'entity_index_coverage') {
    if (!config.hasIndexAny) return undefined
    const refreshedAt = Object.prototype.hasOwnProperty.call(config, 'coverageRefreshedAt')
      ? config.coverageRefreshedAt
      : new Date()
    return {
      base_count: String(config.baseCount),
      indexed_count: String(config.indexCount),
      vector_indexed_count: null,
      refreshed_at: refreshedAt,
      organization_id: null,
    }
  }
  if (table === 'custom_entities_storage' && log.limit === 1) {
    // Existence probe used by isCustomEntity/hasCustomEntityStorageRows.
    return (config.rows?.custom_entities_storage ?? []).length ? { one: 1 } : undefined
  }
  // Count subquery / data reads: look for `count` alias in selects. Kysely's
  // `AliasedRawBuilderImpl` exposes the alias via a getter named `alias`
  // (not `name`), and never re-exposes `.as`.
  const hasCount = log.selects.some((s: any) => {
    try { return String(s?.alias ?? s) === 'count' } catch { return false }
  })
  if (hasCount) return { count: String(table === 'entity_indexes' ? config.indexCount : config.baseCount) }
  if (table === 'entity_indexes') {
    return config.hasIndexAny ? { entity_id: 'x' } : undefined
  }
  if (table === 'custom_entities') {
    // Active-registration probe used by isCustomEntity. Returns a row only when the
    // fixture explicitly seeds `rows.custom_entities` (simulating an active overlay /
    // registration row); existing fixtures that omit it keep the unregistered behavior.
    return (config.rows?.custom_entities ?? []).length ? (config.rows!.custom_entities[0]) : undefined
  }
  return undefined
}

function resolveRootTable(log: ChainLog): string {
  let cursor: ChainLog = log
  while (cursor.fromSubquery) cursor = cursor.fromSubquery
  return cursor.table
}

function resolveRows(
  table: string,
  log: ChainLog,
  config: KyselyMockConfig,
  customFieldKeys: Record<string, string[]>,
): any[] {
  const rootTable = resolveRootTable(log)
  if (rootTable === 'custom_field_defs') {
    // Flatten all wheres, grab the `entity_id in [...]` arg if present.
    const args = log.wheres.flatMap((entry: any[]) => entry)
    const inIdx = args.findIndex((a: any, i: number) => a === 'entity_id' && args[i + 1] === 'in')
    const requestedEntities: string[] = inIdx >= 0 && Array.isArray(args[inIdx + 2])
      ? (args[inIdx + 2] as string[])
      : Object.keys(customFieldKeys)
    if (config.customFieldDefs) {
      return config.customFieldDefs.filter((row) => requestedEntities.includes(row.entity_id as string))
    }
    return requestedEntities.flatMap((entityId) =>
      (customFieldKeys[entityId] ?? []).map((key) => ({
        entity_id: entityId,
        key,
        is_active: true,
        kind: config.customFieldKinds?.[key] ?? null,
        tenant_id: null,
      })),
    )
  }
  if (rootTable === 'information_schema.columns') {
    if (config.columns) {
      const args = log.wheres.flatMap((entry: any[]) => entry)
      const tableName = args[args.indexOf('table_name') + 2] as string | undefined
      return config.columns
        .filter((col) => col.table_name === tableName)
        .map((col) => ({ column_name: col.column_name, data_type: col.data_type ?? 'text' }))
    }
    return [
      { column_name: 'id', data_type: 'uuid' },
      { column_name: 'tenant_id', data_type: 'uuid' },
      { column_name: 'organization_id', data_type: 'uuid' },
      { column_name: 'deleted_at', data_type: 'timestamp' },
    ]
  }
  if (config.rows?.[rootTable]) {
    return config.rows[rootTable]
  }
  return []
}

function buildEm(db: any): any {
  return { getKysely: () => db }
}

function buildEmWithOrmMetadata(db: any, classTables: Record<string, string>): any {
  return {
    getKysely: () => db,
    getMetadata: () => ({
      find: (className: string) => (classTables[className] ? { tableName: classTables[className] } : undefined),
      getAll: () => Object.values(classTables).map((tableName) => ({ tableName })),
    }),
  }
}

describe('Hybrid export continuation dispatch', () => {
  test.each(['Hybrid', 'Basic fallback'])('keeps a %s prototype decorator installed before construction', async (kind) => {
    const noIndex = kind === 'Basic fallback'
    const prototype = noIndex ? BasicQueryEngine.prototype : HybridQueryEngine.prototype
    const nativeQuery = prototype.query
    const decorator = jest.spyOn(prototype, 'query').mockImplementation(
      async function (this: BasicQueryEngine | HybridQueryEngine, entity, options) {
        const result = await nativeQuery.call(this, entity, options)
        return { ...result, total: result.total + 100 }
      },
    )
    try {
      const db = createFakeKysely({
        baseTable: 'todos', hasIndexAny: !noIndex, baseCount: 1, indexCount: 1, rows: { todos: [{ id: 'visible' }] },
      })
      const em = buildEm(db)
      const fallback = new BasicQueryEngine(em)
      const engine = new HybridQueryEngine(em, fallback)
      const opts = {
        tenantId: 't1',
        fields: noIndex ? ['id', 'cf:priority'] : ['id'],
        page: { page: 2, pageSize: 1 },
      }

      expect(await queryExportContinuation(engine, 'example:todo', opts)).toMatchObject({
        items: [{ id: 'visible' }], page: 2, pageSize: 1, total: 101,
      })
      expect(decorator).toHaveBeenCalledWith('example:todo', opts)
      expect(decorator.mock.contexts[0]).toBe(noIndex ? fallback : engine)
    } finally {
      decorator.mockRestore()
    }
  })
})

describe('HybridQueryEngine', () => {
  const originalAutoReindex = process.env.QUERY_INDEX_AUTO_REINDEX
  const originalForcePartial = process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES
  const originalCoverageTtl = process.env.QUERY_INDEX_COVERAGE_CACHE_MS
  const originalCoverageOptimization = process.env.OPTIMIZE_INDEX_COVERAGE_STATS

  beforeEach(() => {
    delete process.env.QUERY_INDEX_AUTO_REINDEX
    delete process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES
    delete process.env.QUERY_INDEX_COVERAGE_CACHE_MS
    delete process.env.OPTIMIZE_INDEX_COVERAGE_STATS
  })

  afterEach(() => {
    if (originalAutoReindex === undefined) delete process.env.QUERY_INDEX_AUTO_REINDEX
    else process.env.QUERY_INDEX_AUTO_REINDEX = originalAutoReindex
    if (originalForcePartial === undefined) delete process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES
    else process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES = originalForcePartial
    if (originalCoverageTtl === undefined) delete process.env.QUERY_INDEX_COVERAGE_CACHE_MS
    else process.env.QUERY_INDEX_COVERAGE_CACHE_MS = originalCoverageTtl
    if (originalCoverageOptimization === undefined) delete process.env.OPTIMIZE_INDEX_COVERAGE_STATS
    else process.env.OPTIMIZE_INDEX_COVERAGE_STATS = originalCoverageOptimization
    jest.clearAllMocks()
  })

  test.each([
    { $or: [] },
    { $and: [{ status: 'open' }, { $or: [] }] },
    { status: { $unsupported: 'open' } },
    [{ field: 'status', op: 'unsupported', value: 'open' }] as unknown as Filter[],
  ])('rejects invalid filters in indexed, fallback and custom storage: %j', async (filters) => {
    for (const mode of ['indexed', 'fallback', 'custom']) {
      const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 1, indexCount: 1 })
      const em = buildEm(db)
      const fallback = new BasicQueryEngine(em, () => db)
      const fallbackQuery = jest.spyOn(fallback, 'query')
      const engine = new HybridQueryEngine(em, fallback)

      await expect(engine.query('example:todo', {
        tenantId: 't1',
        organizationId: 'org1',
        forceCustomEntityStorage: mode === 'custom',
        omitAutomaticTenantOrgScope: mode === 'fallback',
        filters,
      })).rejects.toBeInstanceOf(TypeError)
      expect(fallbackQuery).not.toHaveBeenCalled()
    }
  })

  test('serves fresh coverage snapshots without recomputing coverage counts', async () => {
    process.env.QUERY_INDEX_COVERAGE_CACHE_MS = '300000'
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 10,
      indexCount: 4,
      coverageRefreshedAt: new Date(),
    })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as any)

    const snapshot = await (engine as any).getStoredCoverageSnapshot('example:todo', 't1', 'org1', false)

    expect(snapshot).toEqual({ baseCount: 10, indexedCount: 4 })
    expect((db._chains as ChainLog[]).some((chain) => chain.table === 'todos')).toBe(false)
    expect((db._chains as ChainLog[]).some((chain) => chain.table === 'entity_indexes' && chain.selects.length > 0)).toBe(false)
    expect(db._mutations).toEqual([])
  })

  test('synchronously refreshes stale coverage snapshots when optimization flag is disabled', async () => {
    process.env.QUERY_INDEX_COVERAGE_CACHE_MS = '1000'
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 10,
      indexCount: 4,
      coverageRefreshedAt: new Date(Date.now() - 10_000),
    })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as any)

    const snapshot = await (engine as any).getStoredCoverageSnapshot('example:todo', 't1', 'org1', false)

    expect(snapshot).toEqual({ baseCount: 10, indexedCount: 4 })
    expect((db._chains as ChainLog[]).some((chain) => chain.table === 'todos')).toBe(true)
    expect((db._chains as ChainLog[]).some((chain) => chain.table === 'entity_indexes')).toBe(true)
    expect(db._mutations).toEqual(expect.arrayContaining([
      { kind: 'insert', table: 'entity_index_coverage' },
    ]))
  })

  test('serves stale coverage snapshots and schedules refresh when optimization flag is enabled', async () => {
    process.env.QUERY_INDEX_COVERAGE_CACHE_MS = '1000'
    process.env.OPTIMIZE_INDEX_COVERAGE_STATS = 'true'
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 10,
      indexCount: 4,
      coverageRefreshedAt: new Date(Date.now() - 10_000),
    })
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as any, () => ({ emitEvent }))

    const snapshot = await (engine as any).getStoredCoverageSnapshot('example:todo', 't1', 'org1', false)
    await Promise.resolve()
    await Promise.resolve()

    expect(snapshot).toEqual({ baseCount: 10, indexedCount: 4 })
    expect((db._chains as ChainLog[]).some((chain) => chain.table === 'todos')).toBe(false)
    expect(db._mutations).toEqual([])
    expect(emitEvent).toHaveBeenCalledWith('query_index.coverage.refresh', {
      entityType: 'example:todo',
      tenantId: 't1',
      organizationId: 'org1',
      withDeleted: false,
      delayMs: 0,
    })
  })

  test('joins an in-flight coverage refresh for every concurrent reader', async () => {
    process.env.QUERY_INDEX_COVERAGE_CACHE_MS = '1000'
    process.env.OPTIMIZE_INDEX_COVERAGE_STATS = 'true'
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 10, indexCount: 4, coverageRefreshedAt: new Date(0) })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const emitEvent = jest.fn(async () => { await gate })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as never, () => ({ emitEvent }))
    const reader = engine as unknown as { getStoredCoverageSnapshot: (entity: string, tenant: string, org: string, deleted: boolean) => Promise<unknown> }
    let settled = 0
    const read = () => reader.getStoredCoverageSnapshot('example:todo', 't1', 'org1', false).then(() => { settled += 1 })
    const first = read()
    const second = read()
    await new Promise((resolve) => setImmediate(resolve))
    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(settled).toBe(0)
    release()
    await Promise.all([first, second])
    expect(settled).toBe(2)
  })

  test('falls back when wantsCf but no index rows exist', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 5, indexCount: 0 })
    const em = buildEm(db)
    const fallback = { query: jest.fn().mockResolvedValue({ items: [], page: 1, pageSize: 20, total: 0 }) }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    await engine.query('example:todo', { fields: ['id', 'cf:priority'], includeCustomFields: true, organizationId: 'org1', tenantId: 't1' })
    expect(fallback.query).toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  test('retains the batched keyset reader on page one when the index is missing', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 5, indexCount: 0 })
    const fallback = { query: jest.fn() }
    const readPage = jest.fn(async () => ({ items: [] }))
    registerExportContinuation(fallback, fallback.query, readPage)
    const engine = new HybridQueryEngine(buildEm(db), fallback)
    const readIds = jest.fn(async () => [])
    const options = {
      fields: ['id'],
      filters: { 'cf:priority': { $eq: 'high' } },
      organizationId: 'org1',
      tenantId: 't1',
      page: { page: 1, pageSize: 50 },
      decryptEncryptedFields: false,
    }

    await expect(queryExportContinuation(engine, 'example:todo', options, { allowPageOne: true, readIds }))
      .resolves.toEqual({ items: [] })
    expect(readPage).toHaveBeenCalledWith('example:todo', options, readIds)
    expect(fallback.query).not.toHaveBeenCalled()
  })

  test('falls back when a cf sort is the only custom-field signal and no index rows exist', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 5, indexCount: 0 })
    const em = buildEm(db)
    const fallback = { query: jest.fn().mockResolvedValue({ items: [], page: 1, pageSize: 20, total: 0 }) }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    const opts = {
      fields: ['id'],
      sort: [{ field: 'cf:priority', dir: SortDir.Asc }],
      organizationId: 'org1',
      tenantId: 't1',
    }
    await engine.query('example:todo', opts)

    expect(fallback.query).toHaveBeenCalledWith('example:todo', opts)
  })

  test('falls back and warns on partial coverage when a cf sort is the only custom-field signal', async () => {
    process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES = 'false'
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 10, indexCount: 1 })
    const em = buildEm(db)
    const fallback = { query: jest.fn().mockResolvedValue({ items: [], page: 1, pageSize: 20, total: 0 }) }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))
    mockLogger.warn.mockClear()

    // The auto-reindex debounce is process-global; opting out keeps this test
    // from consuming the slot a later test asserts on.
    const result = await engine.query('example:todo', {
      fields: ['id'],
      sort: [{ field: 'cf:priority', dir: SortDir.Asc }],
      organizationId: 'org1',
      tenantId: 't1',
      skipAutoReindex: true,
    })

    expect(fallback.query).toHaveBeenCalled()
    expect(result.meta?.partialIndexWarning).toEqual(expect.objectContaining({
      entity: 'example:todo', baseCount: 10, indexedCount: 1,
    }))
    expect((mockLogger.warn.mock.calls[0] || [])[0]).toContain('Partial index coverage')
  })

  test('sorts a base-table page by the first non-null date and breaks ties by id', async () => {
    const table = 'sales_quotes'
    const db = createFakeKysely({
      baseTable: table,
      hasIndexAny: true,
      baseCount: 4,
      indexCount: 4,
      columns: ['id', 'tenant_id', 'organization_id', 'placed_at', 'valid_until', 'created_at'].map((column_name) => ({
        table_name: table,
        column_name,
      })),
    })
    const fallback = { query: jest.fn() }
    const engine = new HybridQueryEngine(
      buildEm(db),
      fallback as unknown as BasicQueryEngine,
      () => ({ emitEvent: jest.fn().mockResolvedValue(undefined) }),
    )

    await engine.query('sales:sales_quote', {
      fields: ['id'],
      sort: [{ field: 'placed_at', fallbackFields: ['valid_until', 'created_at'], dir: SortDir.Asc }],
      organizationId: 'org1',
      tenantId: 't1',
      page: { page: 2, pageSize: 2 },
    })

    expect(fallback.query).not.toHaveBeenCalled()
    const dataQuery = db._chains.find((chain: ChainLog) => chain.table === table && chain.orderBys.length > 0)
    expect(dataQuery).toBeDefined()
    const [[expression, direction], tiebreak] = dataQuery!.orderBys
    expect(JSON.stringify(expression.toOperationNode())).toMatch(/coalesce\(.*placed_at.*valid_until.*created_at/)
    expect(direction).toBe('asc')
    expect(tiebreak).toEqual(['b.id', 'asc'])
  })

  test('casts a numeric-kind cf sort to numeric instead of ordering it as jsonb text (#5674)', async () => {
    const db = createFakeKysely({
      baseTable: 'todos', hasIndexAny: true, baseCount: 3, indexCount: 3,
      customFieldKinds: { priority: 'float' },
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    await engine.query('example:todo', {
      fields: ['id'],
      sort: [{ field: 'cf:priority', dir: SortDir.Asc }],
      organizationId: 'org1',
      tenantId: 't1',
    })

    expect(fallback.query).not.toHaveBeenCalled()
    const dataChain = (db._chains as ChainLog[]).find((c) => c.table === 'todos' && c.orderBys.length > 0)
    expect(dataChain).toBeTruthy()
    const serialized = JSON.stringify(dataChain!.orderBys.flat().map((arg: any) =>
      typeof arg?.toOperationNode === 'function' ? arg.toOperationNode() : arg,
    ))
    expect(serialized).toContain('::numeric')
    expect(serialized).toContain('NULLS LAST')
    // A cf sort with no explicit `id` key still gets the stable tiebreak.
    expect(dataChain!.orderBys[dataChain!.orderBys.length - 1]).toEqual(['b.id', SortDir.Asc])
  })

  test('guards a numeric-kind cf sort cast with jsonb_typeof so a non-numeric doc value (ciphertext, a multi-value array) sorts as NULL instead of raising 22P02 (#5674)', async () => {
    const db = createFakeKysely({
      baseTable: 'todos', hasIndexAny: true, baseCount: 3, indexCount: 3,
      customFieldKinds: { priority: 'float' },
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    await engine.query('example:todo', {
      fields: ['id'],
      sort: [{ field: 'cf:priority', dir: SortDir.Asc }],
      organizationId: 'org1',
      tenantId: 't1',
    })

    expect(fallback.query).not.toHaveBeenCalled()
    const dataChain = (db._chains as ChainLog[]).find((c) => c.table === 'todos' && c.orderBys.length > 0)
    expect(dataChain).toBeTruthy()
    const serialized = JSON.stringify(dataChain!.orderBys.flat().map((arg: any) =>
      typeof arg?.toOperationNode === 'function' ? arg.toOperationNode() : arg,
    ))
    // Not an unconditional `(...)::numeric` — a guarded CASE that only casts
    // when the doc value's jsonb type is actually a number. An encrypted
    // numeric field's ciphertext (`jsonb_typeof` = 'string') or a multi-value
    // source's JSON array (`jsonb_typeof` = 'array') falls through to NULL
    // instead of raising Postgres 22P02 for the whole list request.
    expect(serialized).toContain('jsonb_typeof')
    expect(serialized).toContain("'number'")
    expect(serialized).toContain('::numeric')
  })

  test('keeps ordering a text-kind cf sort as text, still with a trailing id tiebreak', async () => {
    const db = createFakeKysely({
      baseTable: 'todos', hasIndexAny: true, baseCount: 3, indexCount: 3,
      customFieldKinds: { priority: 'text' },
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    await engine.query('example:todo', {
      fields: ['id'],
      sort: [{ field: 'cf:priority', dir: SortDir.Asc }],
      organizationId: 'org1',
      tenantId: 't1',
    })

    expect(fallback.query).not.toHaveBeenCalled()
    const dataChain = (db._chains as ChainLog[]).find((c) => c.table === 'todos' && c.orderBys.length > 0)
    expect(dataChain).toBeTruthy()
    const serialized = JSON.stringify(dataChain!.orderBys.flat().map((arg: any) =>
      typeof arg?.toOperationNode === 'function' ? arg.toOperationNode() : arg,
    ))
    expect(serialized).not.toContain('::numeric')
    expect(dataChain!.orderBys[dataChain!.orderBys.length - 1]).toEqual(['b.id', SortDir.Asc])
  })

  test('keeps l10n-only sorts off the custom-field branch', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 5, indexCount: 0 })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    // Neither engine ever applies an `l10n:` ordering — both drop it while
    // resolving sorts — so it must not pay the coverage probes or divert the
    // query to the ORM engine for an ordering that is thrown away.
    await engine.query('example:todo', {
      fields: ['id'],
      sort: [{ field: 'l10n:title', dir: SortDir.Asc }],
      organizationId: 'org1',
      tenantId: 't1',
    })

    expect(fallback.query).not.toHaveBeenCalled()
  })

  test('keeps base-column-only sorts off the custom-field branch', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 5, indexCount: 0 })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    await engine.query('example:todo', {
      fields: ['id'],
      sort: [{ field: 'id', dir: SortDir.Desc }],
      organizationId: 'org1',
      tenantId: 't1',
    })

    expect(fallback.query).not.toHaveBeenCalled()
  })

  test('falls back and warns on partial coverage', async () => {
    process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES = 'false'
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 10, indexCount: 1 })
    const em = buildEm(db)
    const fallback = { query: jest.fn().mockResolvedValue({ items: [], page: 1, pageSize: 20, total: 0 }) }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))
    mockLogger.warn.mockClear()
    const warnSpy = mockLogger.warn

    await engine.query('example:todo', { fields: ['id', 'cf:priority'], includeCustomFields: true, organizationId: 'org1', tenantId: 't1' })
    expect(fallback.query).toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalled()
    const msg = (warnSpy.mock.calls[0] || [])[0] as string
    expect(msg).toContain('Partial index coverage')
    expect(emitEvent).toHaveBeenCalledWith(
      'query_index.reindex',
      expect.objectContaining({ entityType: 'example:todo', tenantId: 't1', organizationId: 'org1', force: false }),
      { persistent: true, tenantId: 't1', organizationId: 'org1' },
    )
    warnSpy.mockRestore()
  })

  test('skips partial coverage warning when entity has no custom fields', async () => {
    const db = createFakeKysely({
      baseTable: 'todos', hasIndexAny: true, baseCount: 8, indexCount: 2, customFieldKeys: {},
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))
    mockLogger.warn.mockClear()
    const warnSpy = mockLogger.warn

    const result = await engine.query('example:todo', {
      fields: ['id'], includeCustomFields: true, organizationId: 'org1', tenantId: 't1',
    })

    expect(fallback.query).not.toHaveBeenCalled()
    expect(result.meta?.partialIndexWarning).toBeUndefined()
    expect(warnSpy).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  test('emits partial coverage metadata when forcing query index usage', async () => {
    process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES = 'true'
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 10, indexCount: 4 })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))
    mockLogger.warn.mockClear()
    const warnSpy = mockLogger.warn

    const result = await engine.query('example:todo', {
      fields: ['id', 'cf:priority'], includeCustomFields: true, organizationId: 'org1', tenantId: 't1',
    })

    expect(fallback.query).not.toHaveBeenCalled()
    expect(result.meta?.partialIndexWarning).toEqual(expect.objectContaining({ entity: 'example:todo' }))
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  test('does not fall back on partial coverage when only projecting base fields', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 10, indexCount: 4 })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))
    mockLogger.warn.mockClear()
    const warnSpy = mockLogger.warn

    await engine.query('example:todo', {
      fields: ['id'], includeCustomFields: true, organizationId: 'org1', tenantId: 't1',
    })

    expect(fallback.query).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  test('emits partial coverage metadata when global scope is out of sync', async () => {
    process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES = 'true'
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 5, indexCount: 5 })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    jest.spyOn(engine as any, 'indexCoverageStats')
      .mockImplementationOnce(async () => ({ baseCount: 5, indexedCount: 5 }))
      .mockImplementationOnce(async () => ({ baseCount: 10, indexedCount: 7 }))

    mockLogger.warn.mockClear()
    const warnSpy = mockLogger.warn

    const result = await engine.query('example:todo', {
      fields: ['id', 'cf:priority'], includeCustomFields: true, organizationId: 'org1', tenantId: 't1',
    })

    expect(fallback.query).not.toHaveBeenCalled()
    expect(result.meta?.partialIndexWarning).toEqual(expect.objectContaining({ entity: 'example:todo', scope: 'global' }))
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  test('propagates partial coverage metadata from custom field sources', async () => {
    process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES = 'true'
    const db = createFakeKysely({ baseTable: 'customer_entities', hasIndexAny: true, baseCount: 5, indexCount: 5 })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    const originalResolve = (engine as any).resolveCoverageGap.bind(engine)
    jest.spyOn(engine as any, 'resolveCoverageGap')
      .mockImplementationOnce(originalResolve)
      .mockImplementationOnce(async () => ({ stats: { baseCount: 8, indexedCount: 6 }, scope: 'scoped' }))
      .mockImplementation(originalResolve)

    const result = await engine.query('customers:customer_entity', {
      tenantId: 't1', organizationId: 'org1',
      fields: ['id', 'cf:birthday'],
      includeCustomFields: ['birthday'],
      customFieldSources: [{
        entityId: 'customers:customer_person_profile',
        table: 'customer_people', alias: 'person_profile',
        recordIdColumn: 'id',
        join: { fromField: 'id', toField: 'entity_id' },
      }],
      page: { page: 1, pageSize: 10 },
    })

    expect(result.meta?.partialIndexWarning).toEqual(expect.objectContaining({ entity: 'customers:customer_person_profile' }))
  })

  test('detects mismatch when index count exceeds base count', async () => {
    process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES = 'true'
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 10, indexCount: 12 })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))
    mockLogger.warn.mockClear()
    const warnSpy = mockLogger.warn

    const result = await engine.query('example:todo', {
      fields: ['id', 'cf:priority'], includeCustomFields: true, organizationId: 'org1', tenantId: 't1',
    })

    expect(fallback.query).not.toHaveBeenCalled()
    expect(result.meta?.partialIndexWarning).toEqual(expect.objectContaining({ entity: 'example:todo' }))
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  test('uses hybrid path when coverage is complete', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 10, indexCount: 10 })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    await engine.query('example:todo', {
      fields: ['id', 'cf:priority'], includeCustomFields: true, organizationId: 'org1', tenantId: 't1',
      page: { page: 1, pageSize: 5 },
    })
    expect(fallback.query).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  test('decrypts selected base fields with organization fallback when rows omit scope columns', async () => {
    const db = createFakeKysely({
      baseTable: 'users',
      hasIndexAny: true,
      baseCount: 1,
      indexCount: 1,
      rows: {
        users: [{ id: 'user-1', name: 'encrypted-name', tenant_id: 't1' }],
      },
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const decryptEntityPayload = jest.fn(async () => ({ name: 'Alice Owner' }))
    const engine = new HybridQueryEngine(
      em,
      fallback as any,
      () => ({ emitEvent }),
      undefined,
      () => ({ decryptEntityPayload }),
    )

    const result = await engine.query('auth:user', {
      fields: ['id', 'name'],
      organizationId: 'org1',
      tenantId: 't1',
      page: { page: 1, pageSize: 50 },
    })

    expect(fallback.query).not.toHaveBeenCalled()
    expect(decryptEntityPayload).toHaveBeenCalledWith(
      'auth:user',
      expect.objectContaining({ id: 'user-1', name: 'encrypted-name' }),
      't1',
      'org1',
      { em: expect.anything() },
    )
    expect(result.items).toEqual([
      expect.objectContaining({ id: 'user-1', name: 'Alice Owner' }),
    ])
  })

  test('sorts encrypted base fields after decryption before pagination', async () => {
    const db = createFakeKysely({
      baseTable: 'customer_entities',
      hasIndexAny: true,
      baseCount: 5,
      indexCount: 5,
      columns: [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
      rows: {
        customer_entities: [
          { id: '3', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-c' },
          { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-a' },
          { id: '5', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-e' },
          { id: '2', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-b' },
          { id: '4', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-d' },
        ],
      },
    })
    const namesById: Record<string, string> = {
      '1': 'Alice',
      '2': 'Bob',
      '3': 'Charlie',
      '4': 'Dave',
      '5': 'Eve',
    }
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(
      em,
      fallback as any,
      () => ({ emitEvent }),
      undefined,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['display_name'],
        decryptEntityPayload: async (_entityId, payload) => ({
          display_name: namesById[String(payload.id)],
        }),
      }),
    )

    const result = await engine.query('customers:customer_entity', {
      // `tenant_id` is requested for output but is not a sort field, so phase 1
      // (id + sort columns only) should select fewer columns than phase 2 (full row).
      fields: ['id', 'display_name', 'tenant_id'],
      organizationId: 'org1',
      tenantId: 't1',
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 2, pageSize: 2 },
    })

    expect(fallback.query).not.toHaveBeenCalled()
    expect(result.items.map((item: any) => item.display_name)).toEqual(['Charlie', 'Dave'])
    const customerEntityChains = db._chains.filter((chain: ChainLog) => chain.table === 'customer_entities')
    // count (optimized path), phase 1 (slim id+sort-column scan), phase 2 (full fetch).
    expect(customerEntityChains.length).toBe(3)
    const [phase1Chain, phase2Chain] = customerEntityChains.slice(-2)
    // Phase 1: no SQL order/limit — the full candidate set is fetched, decrypted,
    // and sorted in memory.
    expect(phase1Chain.orderBys).toEqual([])
    expect(phase1Chain.limit).toBeNull()
    // Phase 2: filtered by `id in [...]`, no SQL order/limit needed since the id
    // list already bounds it to the page.
    expect(phase2Chain.orderBys).toEqual([])
    expect(phase2Chain.limit).toBeNull()
    expect(phase2Chain.offset).toBeNull()
    expect(phase2Chain.wheres.some((args: any[]) => args.includes('in'))).toBe(true)
  })

  // Mirrors the BasicQueryEngine multi-sort test: `list.tiebreakSortField` sends a
  // second sort element, and both engines serve the sales line routes depending on
  // configuration, so both have to emit every element into ORDER BY. Unencrypted
  // path — the encrypted path sorts in memory and is covered above.
  test('emits every sort element as an ORDER BY column, in order', async () => {
    const db = createFakeKysely({
      baseTable: 'sales_order_lines',
      hasIndexAny: true,
      baseCount: 2,
      indexCount: 2,
      columns: [
        { table_name: 'sales_order_lines', column_name: 'id' },
        { table_name: 'sales_order_lines', column_name: 'tenant_id' },
        { table_name: 'sales_order_lines', column_name: 'organization_id' },
        { table_name: 'sales_order_lines', column_name: 'deleted_at' },
        { table_name: 'sales_order_lines', column_name: 'line_number' },
      ],
      rows: {
        sales_order_lines: [
          { id: 'b', tenant_id: 't1', organization_id: 'org1', line_number: 0 },
          { id: 'a', tenant_id: 't1', organization_id: 'org1', line_number: 0 },
        ],
      },
    })
    const engine = new HybridQueryEngine(
      buildEm(db),
      { query: jest.fn() } as any,
      () => ({ emitEvent: jest.fn().mockResolvedValue(undefined) }),
      undefined,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => [],
      }),
    )

    await engine.query('sales:sales_order_line', {
      fields: ['id', 'line_number'],
      organizationId: 'org1',
      tenantId: 't1',
      sort: [
        { field: 'line_number', dir: SortDir.Asc },
        { field: 'id', dir: SortDir.Asc },
      ],
      page: { page: 1, pageSize: 10 },
    })

    const lineChains = db._chains.filter((chain: ChainLog) => chain.table === 'sales_order_lines')
    const orderedChain = lineChains.find((chain: ChainLog) => chain.orderBys.length > 0)
    expect(orderedChain?.orderBys).toEqual([
      ['b.line_number', 'asc'],
      ['b.id', 'asc'],
    ])
  })

  test('paginates encrypted-sorted results correctly on page 1 and the tail page', async () => {
    const db = createFakeKysely({
      baseTable: 'customer_entities',
      hasIndexAny: true,
      baseCount: 5,
      indexCount: 5,
      columns: [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
      rows: {
        customer_entities: [
          { id: '3', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-c' },
          { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-a' },
          { id: '5', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-e' },
          { id: '2', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-b' },
          { id: '4', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-d' },
        ],
      },
    })
    const namesById: Record<string, string> = {
      '1': 'Alice', '2': 'Bob', '3': 'Charlie', '4': 'Dave', '5': 'Eve',
    }
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(
      em,
      fallback as any,
      () => ({ emitEvent }),
      undefined,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['display_name'],
        decryptEntityPayload: async (_entityId, payload) => ({
          display_name: namesById[String(payload.id)],
        }),
      }),
    )

    const page1 = await engine.query('customers:customer_entity', {
      fields: ['id', 'display_name'],
      organizationId: 'org1',
      tenantId: 't1',
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 2 },
    })
    expect(page1.items.map((item: any) => item.display_name)).toEqual(['Alice', 'Bob'])

    const page3 = await engine.query('customers:customer_entity', {
      fields: ['id', 'display_name'],
      organizationId: 'org1',
      tenantId: 't1',
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 3, pageSize: 2 },
    })
    expect(page3.items.map((item: any) => item.display_name)).toEqual(['Eve'])
  })

  test('keeps order and page boundaries of an encrypted sort across ties, folding, numbers and nulls', async () => {
    const namesById: Record<string, string | null> = {
      '1': 'item 10', '2': 'Éclair', '3': null, '4': 'eclair', '5': 'item 2', '6': 'ECLAIR',
    }
    const db = createFakeKysely({
      baseTable: 'customer_entities',
      hasIndexAny: true,
      baseCount: 6,
      indexCount: 6,
      columns: [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
      rows: {
        customer_entities: ['3', '6', '1', '4', '5', '2'].map((id) => ({
          id, tenant_id: 't1', organization_id: 'org1', display_name: `cipher-${id}`,
        })),
      },
    })
    const em = buildEm(db)
    const fallback = new BasicQueryEngine(em)
    const fallbackQuery = jest.spyOn(fallback, 'query')
    const engine = new HybridQueryEngine(
      em,
      fallback,
      () => ({ emitEvent: jest.fn().mockResolvedValue(undefined) }),
      undefined,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['display_name'],
        decryptEntityPayload: async (_entityId, payload) => ({
          display_name: namesById[String(payload.id)],
        }),
      }),
    )

    const pageIds = async (dir: SortDir) => {
      const pages: string[][] = []
      for (const page of [1, 2, 3]) {
        const result = await engine.query<{ id: string }>('customers:customer_entity', {
          fields: ['id', 'display_name'],
          organizationId: 'org1',
          tenantId: 't1',
          sort: [{ field: 'display_name', dir }],
          page: { page, pageSize: 2 },
        })
        pages.push(result.items.map(({ id }) => id))
      }
      return pages
    }

    expect(await pageIds(SortDir.Asc)).toEqual([['2', '4'], ['6', '5'], ['1', '3']])
    expect(await pageIds(SortDir.Desc)).toEqual([['3', '1'], ['5', '2'], ['4', '6']])
    expect(fallbackQuery).not.toHaveBeenCalled()
  })

  test('phase-1 encrypted sort uses createFieldDecryptor once per scope with top-k page selection (#11486)', async () => {
    const namesById = new Map<string, string>()
    const rows = Array.from({ length: 40 }, (_, index) => {
      const id = `id-${String(39 - index).padStart(3, '0')}`
      const plain = `Name ${String(index % 10).padStart(2, '0')}`
      namesById.set(id, plain)
      return { id, tenant_id: 't1', organization_id: 'org1', display_name: `cipher-${id}` }
    })
    const db = createFakeKysely({
      baseTable: 'customer_entities',
      hasIndexAny: true,
      baseCount: rows.length,
      indexCount: rows.length,
      columns: [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
      rows: { customer_entities: rows },
    })
    const em = buildEm(db)
    const fallback = new BasicQueryEngine(em)
    let phase1SyncCalls = 0
    const createFieldDecryptor = jest.fn(async () => ({
      decrypt: (payload: Record<string, unknown>) => {
        phase1SyncCalls += 1
        return {
          payload: { display_name: namesById.get(String(payload.id)) ?? payload.display_name },
          needsSlowPath: false as const,
        }
      },
    }))
    const decryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({
      display_name: namesById.get(String(payload.id)) ?? payload.display_name,
    }))
    const engine = new HybridQueryEngine(
      em,
      fallback,
      () => ({ emitEvent: jest.fn().mockResolvedValue(undefined) }),
      undefined,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['display_name'],
        createFieldDecryptor,
        decryptEntityPayload,
      }) as any,
    )

    const result = await engine.query<{ id: string; display_name: string }>('customers:customer_entity', {
      fields: ['id', 'display_name'],
      organizationId: 'org1',
      tenantId: 't1',
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 5 },
    })

    expect(createFieldDecryptor).toHaveBeenCalledTimes(1)
    expect(createFieldDecryptor).toHaveBeenCalledWith('customers:customer_entity', 't1', 'org1', { em })
    expect(phase1SyncCalls).toBe(40)
    expect(decryptEntityPayload).toHaveBeenCalledTimes(40)
    expect(result.items.map(({ id, display_name }) => ({ id, display_name }))).toEqual([
      { id: 'id-009', display_name: 'Name 00' },
      { id: 'id-019', display_name: 'Name 00' },
      { id: 'id-029', display_name: 'Name 00' },
      { id: 'id-039', display_name: 'Name 00' },
      { id: 'id-008', display_name: 'Name 01' },
    ])
  })

  test('sorts encrypted base fields in all-organization scope', async () => {
    const db = createFakeKysely({
      baseTable: 'customer_entities',
      hasIndexAny: true,
      baseCount: 3,
      indexCount: 3,
      columns: [
        { table_name: 'customer_entities', column_name: 'id' },
        { table_name: 'customer_entities', column_name: 'tenant_id' },
        { table_name: 'customer_entities', column_name: 'organization_id' },
        { table_name: 'customer_entities', column_name: 'deleted_at' },
        { table_name: 'customer_entities', column_name: 'display_name' },
      ],
      rows: {
        customer_entities: [
          { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-c' },
          { id: '2', tenant_id: 't1', organization_id: 'org2', display_name: 'cipher-a' },
          { id: '3', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-b' },
        ],
      },
    })
    const namesById: Record<string, string> = {
      '1': 'Combocompany',
      '2': 'Aardvark Solutions',
      '3': 'Beta Corp',
    }
    const orgById: Record<string, string> = {
      '1': 'org1',
      '2': 'org2',
      '3': 'org1',
    }
    const encryptedFieldLookups: Array<string | null | undefined> = []
    const decryptScopes: Array<string | null> = []
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(
      em,
      fallback as any,
      () => ({ emitEvent }),
      undefined,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: async (_entityId, _tenantId, organizationId) => {
          encryptedFieldLookups.push(organizationId)
          return organizationId == null ? ['display_name'] : []
        },
        decryptEntityPayload: async (_entityId, payload, _tenantId, organizationId) => {
          decryptScopes.push(organizationId ?? null)
          const id = String(payload.id)
          return organizationId === orgById[id] ? { display_name: namesById[id] } : {}
        },
      }),
    )

    const result = await engine.query('customers:customer_entity', {
      fields: ['id', 'display_name', 'organization_id'],
      organizationIds: ['org1', 'org2'],
      tenantId: 't1',
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 3 },
    })

    expect(fallback.query).not.toHaveBeenCalled()
    expect(encryptedFieldLookups).toEqual([null])
    expect(decryptScopes.slice(0, 3)).toEqual(['org1', 'org2', 'org1'])
    expect(decryptScopes).toEqual(expect.arrayContaining(['org1', 'org2']))
    expect(result.items.map((item: any) => item.display_name)).toEqual([
      'Aardvark Solutions',
      'Beta Corp',
      'Combocompany',
    ])
    const customerEntityChains = db._chains.filter((chain: ChainLog) => chain.table === 'customer_entities')
    const [phase1Chain, phase2Chain] = customerEntityChains.slice(-2)
    expect(phase1Chain.orderBys).toEqual([])
    expect(phase2Chain.wheres.some((args: any[]) => args.includes('in'))).toBe(true)
  })

  describe('OM_ENCRYPTED_SORT_MAX_ROWS cap', () => {
    const originalEnv = process.env.OM_ENCRYPTED_SORT_MAX_ROWS

    afterEach(() => {
      if (originalEnv === undefined) delete process.env.OM_ENCRYPTED_SORT_MAX_ROWS
      else process.env.OM_ENCRYPTED_SORT_MAX_ROWS = originalEnv
    })

    function buildFixture() {
      const db = createFakeKysely({
        baseTable: 'customer_entities',
        hasIndexAny: true,
        baseCount: 5,
        indexCount: 5,
        columns: [
          { table_name: 'customer_entities', column_name: 'id' },
          { table_name: 'customer_entities', column_name: 'tenant_id' },
          { table_name: 'customer_entities', column_name: 'organization_id' },
          { table_name: 'customer_entities', column_name: 'deleted_at' },
          { table_name: 'customer_entities', column_name: 'display_name' },
        ],
        rows: {
          customer_entities: [
            { id: '3', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-c' },
            { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-a' },
            { id: '5', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-e' },
            { id: '2', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-b' },
            { id: '4', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-d' },
          ],
        },
      })
      const namesById: Record<string, string> = {
        '1': 'Alice', '2': 'Bob', '3': 'Charlie', '4': 'Dave', '5': 'Eve',
      }
      const em = buildEm(db)
      const fallback = { query: jest.fn() }
      const emitEvent = jest.fn().mockResolvedValue(undefined)
      const engine = new HybridQueryEngine(
        em,
        fallback as any,
        () => ({ emitEvent }),
        undefined,
        () => ({
          isEnabled: () => true,
          getEncryptedFieldNames: async () => ['display_name'],
          decryptEntityPayload: async (_entityId, payload) => ({
            display_name: namesById[String(payload.id)],
          }),
        }),
      )
      return { db, engine }
    }

    test('unset: no limit on the phase-1 scan, no warning', async () => {
      delete process.env.OM_ENCRYPTED_SORT_MAX_ROWS
      const { db, engine } = buildFixture()
      const result = await engine.query('customers:customer_entity', {
        fields: ['id', 'display_name'],
        organizationId: 'org1',
        tenantId: 't1',
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 2 },
      })
      expect(result.meta?.encryptedSortRowCapWarning).toBeUndefined()
      const [phase1Chain] = db._chains
        .filter((chain: ChainLog) => chain.table === 'customer_entities')
        .slice(-2)
      expect(phase1Chain.limit).toBeNull()
    })

    test('set but not exceeded: no warning, identical results to uncapped', async () => {
      process.env.OM_ENCRYPTED_SORT_MAX_ROWS = '10'
      const { engine } = buildFixture()
      const result = await engine.query('customers:customer_entity', {
        fields: ['id', 'display_name'],
        organizationId: 'org1',
        tenantId: 't1',
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 2 },
      })
      expect(result.meta?.encryptedSortRowCapWarning).toBeUndefined()
      expect(result.items.map((item: any) => item.display_name)).toEqual(['Alice', 'Bob'])
    })

    test('set and exceeded: caps + orders the phase-1 scan and attaches a warning', async () => {
      process.env.OM_ENCRYPTED_SORT_MAX_ROWS = '3'
      const { db, engine } = buildFixture()
      const result = await engine.query('customers:customer_entity', {
        fields: ['id', 'display_name'],
        organizationId: 'org1',
        tenantId: 't1',
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 2 },
      })
      expect(result.meta?.encryptedSortRowCapWarning).toEqual({
        entity: 'customers:customer_entity',
        sortFields: ['display_name'],
        maxRows: 3,
        totalMatched: 5,
      })
      const [phase1Chain] = db._chains
        .filter((chain: ChainLog) => chain.table === 'customer_entities')
        .slice(-2)
      // cap + 1 probe: truncation is detected from the candidate scan itself,
      // not by comparing against a (possibly capped) total.
      expect(phase1Chain.limit).toBe(4)
      expect(phase1Chain.orderBys).toEqual([['b.id', 'asc']])
    })
  })

  describe('phase-1 encrypted sort join pruning (#11486)', () => {
    const personProfileSource = {
      entityId: 'customers:customer_person_profile' as const,
      table: 'customer_people',
      alias: 'person_profile',
      recordIdColumn: 'id',
      join: { fromField: 'id', toField: 'entity_id', type: 'left' as const },
    }

    function buildPeopleFixture(options?: {
      withCfSortValues?: boolean
      createFieldDecryptor?: TenantDataEncryptionService['createFieldDecryptor']
    }) {
      const rows = options?.withCfSortValues
        ? [
            { id: '1', tenant_id: 't1', organization_id: 'org1', kind: 'person', display_name: 'cipher-dup-1', cf_sector: 'beta' },
            { id: '2', tenant_id: 't1', organization_id: 'org1', kind: 'person', display_name: 'cipher-dup-2', cf_sector: 'alpha' },
            { id: '3', tenant_id: 't1', organization_id: 'org1', kind: 'person', display_name: 'cipher-z', cf_sector: 'gamma' },
          ]
        : [
            { id: '1', tenant_id: 't1', organization_id: 'org1', kind: 'person', display_name: 'cipher-1' },
            { id: '2', tenant_id: 't1', organization_id: 'org1', kind: 'person', display_name: 'cipher-2' },
            { id: '3', tenant_id: 't1', organization_id: 'org1', kind: 'person', display_name: 'cipher-3' },
            { id: '4', tenant_id: 't1', organization_id: 'org1', kind: 'person', display_name: 'cipher-4' },
            { id: '5', tenant_id: 't1', organization_id: 'org1', kind: 'person', display_name: 'cipher-5' },
          ]
      const namesById: Record<string, string | null> = options?.withCfSortValues
        ? { '1': 'Same Name', '2': 'Same Name', '3': 'Zeta' }
        : { '1': 'item 10', '2': 'item 2', '3': 'Alpha', '4': 'alpha', '5': null }
      const db = createFakeKysely({
        baseTable: 'customer_entities',
        hasIndexAny: true,
        baseCount: rows.length,
        indexCount: rows.length,
        columns: [
          { table_name: 'customer_entities', column_name: 'id' },
          { table_name: 'customer_entities', column_name: 'tenant_id' },
          { table_name: 'customer_entities', column_name: 'organization_id' },
          { table_name: 'customer_entities', column_name: 'deleted_at' },
          { table_name: 'customer_entities', column_name: 'kind' },
          { table_name: 'customer_entities', column_name: 'display_name' },
        ],
        rows: { customer_entities: rows },
      })
      const engine = new HybridQueryEngine(
        buildEm(db),
        { query: jest.fn() } as any,
        () => ({ emitEvent: jest.fn().mockResolvedValue(undefined) }),
        undefined,
        () => ({
          isEnabled: () => true,
          getEncryptedFieldNames: async () => ['display_name'],
          decryptEntityPayload: async (_entityId, payload) => ({
            display_name: namesById[String(payload.id)],
          }),
          ...(options?.createFieldDecryptor ? { createFieldDecryptor: options.createFieldDecryptor } : {}),
        }),
      )
      return { db, engine }
    }

    test('emits no unneeded index or profile joins on phase 1 for plain encrypted sorts while preserving phase 2 joins and page boundaries', async () => {
      const { db, engine } = buildPeopleFixture()

      const page1 = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name', 'cf:sector'],
        includeCustomFields: ['sector', 'birthday'],
        customFieldSources: [personProfileSource],
        filters: { kind: { $eq: 'person' } },
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 2 },
      })

      expect(page1.items.map((item: any) => item.id)).toEqual(['3', '4'])
      const customerChains = db._chains.filter((chain: ChainLog) => chain.table === 'customer_entities')
      expect(customerChains).toHaveLength(3)
      const [countChain, phase1Chain, phase2Chain] = customerChains
      // Neither count nor phase 1 should carry the unused index/profile LEFT JOINs.
      expect(countChain.joins).toEqual([])
      expect(phase1Chain.joins).toEqual([])
      // No correlated rowset EXISTS should be emitted when filters touch only base columns.
      expect(db._chains.filter((chain: ChainLog) => chain.table.includes('om_count_seed'))).toEqual([])
      // Phase 2 still joins entity_indexes and the profile source to decorate the page rows.
      expect(phase2Chain.joins).toEqual([
        { kind: 'left', table: 'ei' },
        { kind: 'left', table: 'person_profile' },
        { kind: 'left', table: 'ei_person_profile' },
      ])

      const page2 = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        includeCustomFields: ['sector', 'birthday'],
        customFieldSources: [personProfileSource],
        filters: { kind: { $eq: 'person' } },
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 2, pageSize: 2 },
      })
      const page3 = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        includeCustomFields: ['sector', 'birthday'],
        customFieldSources: [personProfileSource],
        filters: { kind: { $eq: 'person' } },
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 3, pageSize: 2 },
      })
      expect(page2.items.map((item: any) => item.id)).toEqual(['2', '1'])
      expect(page3.items.map((item: any) => item.id)).toEqual(['5'])
    })

    test('keeps index and profile joins on phase 1 when an encrypted sort also sorts by a cf: field', async () => {
      const { db, engine } = buildPeopleFixture({ withCfSortValues: true })

      const result = await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        customFieldSources: [personProfileSource],
        sort: [
          { field: 'display_name', dir: SortDir.Asc },
          { field: 'cf:sector', dir: SortDir.Asc },
        ],
        page: { page: 1, pageSize: 3 },
      })

      expect(result.items.map((item: any) => item.id)).toEqual(['2', '1', '3'])
      const [, phase1Chain, phase2Chain] = db._chains.filter((chain: ChainLog) => chain.table === 'customer_entities')
      expect(phase1Chain.joins).toEqual([
        { kind: 'left', table: 'ei' },
        { kind: 'left', table: 'person_profile' },
        { kind: 'left', table: 'ei_person_profile' },
      ])
      expect(phase2Chain.joins).toEqual(phase1Chain.joins)
    })

    test('a sort that includes a cf: field keeps the per-row decrypt that also opens custom fields', async () => {
      const createFieldDecryptor = jest.fn(async () => ({
        decrypt: (payload: Record<string, unknown>) => ({ payload, needsSlowPath: false as const }),
      }))
      const { engine } = buildPeopleFixture({ withCfSortValues: true, createFieldDecryptor })
      const query = (sort: Array<{ field: string; dir: SortDir }>) => engine.query<{ id: string }>('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        customFieldSources: [personProfileSource],
        sort,
        page: { page: 1, pageSize: 3 },
      })
      const mixed = await query([
        { field: 'display_name', dir: SortDir.Asc },
        { field: 'cf:sector', dir: SortDir.Asc },
      ])
      expect(mixed.items.map((item) => item.id)).toEqual(['2', '1', '3'])
      expect(createFieldDecryptor).not.toHaveBeenCalled()

      await query([{ field: 'display_name', dir: SortDir.Asc }])
      expect(createFieldDecryptor).toHaveBeenCalledTimes(1)
    })

    test.each([
      ['cf: filter', { cf_sector: { $eq: 'tech' } }, 'left' as const],
      ['doc filter', { non_base_doc_field: { $eq: 'vip' } }, 'left' as const],
      ['$or containing a cf: leaf', { $or: [{ kind: { $eq: 'person' } }, { cf_sector: { $eq: 'tech' } }] }, 'left' as const],
      ['inner-joined customFieldSources', { kind: { $eq: 'person' } }, 'inner' as const],
    ])('keeps %s inside phase-1 EXISTS without outer LEFT JOINs', async (_label, filters, joinType) => {
      const { db, engine } = buildPeopleFixture()
      const source = { ...personProfileSource, join: { ...personProfileSource.join, type: joinType } }

      await engine.query('customers:customer_entity', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id', 'display_name'],
        customFieldSources: [source],
        filters,
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 2 },
      })

      const [countChain, phase1Chain, phase2Chain] = db._chains.filter((chain: ChainLog) => chain.table === 'customer_entities')
      // Both count and phase 1 avoid outer joins and confine rowset joins inside EXISTS.
      expect(countChain.joins).toEqual([])
      expect(phase1Chain.joins).toEqual([])
      expect(phase1Chain.wheres.some((args: any[]) => typeof args[0] === 'function')).toBe(true)
      // Two seed subqueries: one for count, one for phase 1; each joins the rowset.
      const seedChains = db._chains.filter((chain: ChainLog) => chain.joins.some((j) => j.table === 'ei') && chain.table !== 'customer_entities')
      expect(seedChains).toHaveLength(2)
      for (const seed of seedChains) {
        expect(seed.joins).toEqual([
          { kind: 'left', table: 'ei' },
          { kind: joinType, table: 'person_profile' },
          { kind: 'left', table: 'ei_person_profile' },
        ])
      }
      expect(phase2Chain.joins).toEqual([
        { kind: 'left', table: 'ei' },
        { kind: joinType, table: 'person_profile' },
        { kind: 'left', table: 'ei_person_profile' },
      ])
    })
  })

  // #4552 Phase 2: the count query is rebuilt (scope + filters only) and bounded
  // by a LIMIT cap+1 probe on a row-producing inner query. No GROUP BY or
  // DISTINCT may sit between the probe LIMIT and the base table, and the index
  // joins the display query carries must not reach the count shape.
  describe('OM_LIST_COUNT_CAP — rebuilt count shape', () => {
    const originalCap = process.env.OM_LIST_COUNT_CAP
    afterEach(() => {
      if (originalCap === undefined) delete process.env.OM_LIST_COUNT_CAP
      else process.env.OM_LIST_COUNT_CAP = originalCap
    })

    function buildFixture(baseCount: number) {
      const db = createFakeKysely({
        baseTable: 'todos',
        hasIndexAny: true,
        baseCount,
        indexCount: baseCount,
        rows: { todos: [{ id: '1', tenant_id: 't1', organization_id: 'org1' }] },
      })
      const em = buildEm(db)
      const fallback = { query: jest.fn() }
      const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent: jest.fn().mockResolvedValue(undefined) }))
      return { db, engine }
    }

    test('optimized path: probe LIMIT cap+1, no GROUP BY, no index joins on the count chain', async () => {
      process.env.OM_LIST_COUNT_CAP = '100'
      const { db, engine } = buildFixture(5)
      await engine.query('example:todo', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id'],
        page: { page: 1, pageSize: 20 },
      })
      const countChain = db._chains.find((chain: ChainLog) => chain.table === 'todos' && chain.limit === 101)
      expect(countChain).toBeTruthy()
      expect(countChain.groupBys).toEqual([])
      expect(countChain.joins).toEqual([])
    })

    test('cf-filtered path: count chain carries no entity_indexes join and no count(distinct)', async () => {
      process.env.OM_LIST_COUNT_CAP = '100'
      const { db, engine } = buildFixture(5)
      await engine.query('example:todo', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id'],
        filters: { cf_priority: { $eq: 'high' } },
        page: { page: 1, pageSize: 20 },
      })
      const countChain = db._chains.find((chain: ChainLog) => chain.table === 'todos' && chain.limit === 101)
      expect(countChain).toBeTruthy()
      expect(countChain.groupBys).toEqual([])
      // The display query joins entity_indexes; the count confines the same
      // rowset inside a correlated EXISTS instead of joining it.
      expect(countChain.joins).toEqual([])
      // The cf predicate reached the count as a WHERE (the EXISTS expression).
      expect(countChain.wheres.length).toBeGreaterThan(0)
    })

    test('cap disabled: count(*) directly on the count shape, no probe subquery, no GROUP BY', async () => {
      process.env.OM_LIST_COUNT_CAP = '0'
      const { db, engine } = buildFixture(5)
      const result = await engine.query('example:todo', {
        tenantId: 't1',
        organizationId: 'org1',
        fields: ['id'],
        page: { page: 1, pageSize: 20 },
      })
      expect(result.total).toBe(5)
      expect(result.meta?.listCountCapWarning).toBeUndefined()
      const countChain = db._chains.find((chain: ChainLog) =>
        chain.table === 'todos' &&
        chain.selects.some((s: any) => { try { return String(s?.alias ?? s) === 'count' } catch { return false } }))
      expect(countChain).toBeTruthy()
      expect(countChain.groupBys).toEqual([])
      expect(countChain.limit).toBeNull()
    })

    test('capped total reports cap with meta.listCountCapWarning on the doc-storage path', async () => {
      process.env.OM_LIST_COUNT_CAP = '2'
      const db = createFakeKysely({
        baseTable: 'custom_entities_storage',
        hasIndexAny: false,
        baseCount: 9,
        indexCount: 0,
        rows: {
          custom_entities: [{ id: 'reg1' }],
          custom_entities_storage: [
            { entity_id: 'a', doc: {} },
            { entity_id: 'b', doc: {} },
            { entity_id: 'c', doc: {} },
          ],
        },
      })
      const em = buildEm(db)
      const fallback = { query: jest.fn() }
      const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent: jest.fn().mockResolvedValue(undefined) }))
      const result = await engine.query('custom:thing', {
        tenantId: 't1',
        page: { page: 1, pageSize: 20 },
      })
      // The fake returns baseCount (9) for any count select; the probe caps it.
      expect(result.total).toBe(2)
      expect(result.meta?.listCountCapWarning).toEqual({ entity: 'custom:thing', cap: 2 })
      const probeChain = db._chains.find((chain: ChainLog) => chain.table === 'custom_entities_storage' && chain.limit === 3)
      expect(probeChain).toBeTruthy()
      expect(probeChain.groupBys).toEqual([])
    })
  })

  test('does not join historical tenant-stamped documents for a tenantless source', async () => {
    const db = createFakeKysely({
      baseTable: 'feature_toggles', hasIndexAny: true, baseCount: 1, indexCount: 1,
      customFieldKeys: { 'feature_toggles:feature_toggle': ['name'] },
      columns: [{ table_name: 'feature_toggles', column_name: 'id' }, { table_name: 'feature_toggles', column_name: 'name' }],
    })
    const conditions: unknown[][] = []
    const selectFrom = db.selectFrom.bind(db)
    db.selectFrom = (table: string) => {
      const chain = selectFrom(table)
      const leftJoin = chain.leftJoin.bind(chain)
      chain.leftJoin = (target: unknown, on: unknown) => {
        if (target === 'entity_indexes as ei' && typeof on === 'function') {
          const join = {
            on: (...args: unknown[]) => { conditions.push(args); return join },
            onRef: () => join,
          }
          on(join)
        }
        return leftJoin(target, on)
      }
      return chain
    }
    const em = buildEmWithOrmMetadata(db, { FeatureToggle: 'feature_toggles' })
    const fallback = { query: jest.fn() }
    const engine = new HybridQueryEngine(em, fallback as never)
    await expect(engine.query('feature_toggles:feature_toggle', { tenantId: 'victim-tenant', fields: ['id', 'cf:name'], includeCustomFields: ['name'] })).rejects.toThrow('unscoped base table requires explicit scope opt-out')
    expect(fallback.query).not.toHaveBeenCalled()
    expect(conditions).toEqual([])
  })

  test('joins entity index aliases for customFieldSources', async () => {
    const db = createFakeKysely({ baseTable: 'customer_entities', hasIndexAny: true, baseCount: 5, indexCount: 5 })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    await engine.query('customers:customer_entity', {
      tenantId: 't1',
      fields: ['id', 'cf:birthday', 'cf:sector'],
      includeCustomFields: ['birthday', 'sector'],
      customFieldSources: [
        {
          entityId: 'customers:customer_person_profile',
          table: 'customer_people', alias: 'person_profile',
          recordIdColumn: 'id',
          join: { fromField: 'id', toField: 'entity_id' },
        },
        {
          entityId: 'customers:customer_company_profile',
          table: 'customer_companies', alias: 'company_profile',
          recordIdColumn: 'id',
          join: { fromField: 'id', toField: 'entity_id' },
        },
      ],
      page: { page: 1, pageSize: 10 },
    })

    expect(fallback.query).not.toHaveBeenCalled()
    // Inspect the data/count queries for the `customer_entities` base table:
    // each should carry the `ei` + per-source (`person_profile` / `company_profile`) joins.
    const baseQueries = (db._chains as ChainLog[]).filter((c) => c.table === 'customer_entities')
    const allJoinTables = baseQueries.flatMap((c) => c.joins.map((j) => j.table))
    expect(allJoinTables).toEqual(expect.arrayContaining([
      'ei', 'person_profile', 'ei_person_profile', 'company_profile', 'ei_company_profile',
    ]))
    expect(emitEvent).not.toHaveBeenCalled()
  })

  test('does not auto reindex when disabled via env', async () => {
    process.env.QUERY_INDEX_AUTO_REINDEX = 'false'
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 10, indexCount: 1 })
    const em = buildEm(db)
    const fallback = { query: jest.fn().mockResolvedValue({ items: [], page: 1, pageSize: 20, total: 0 }) }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))
    mockLogger.warn.mockClear()
    const warnSpy = mockLogger.warn

    await engine.query('example:todo', { fields: ['id', 'cf:priority'], includeCustomFields: true, organizationId: 'org1', tenantId: 't1' })
    // The auto-reindex event (`query_index.reindex`) should not fire.
    const reindexCalls = emitEvent.mock.calls.filter(([name]) => name === 'query_index.reindex')
    expect(reindexCalls).toHaveLength(0)
    warnSpy.mockRestore()
  })
})

// Regression coverage for issue #5968's query-index read path: `resolveCustomFieldKindIndex`
// and the `decryptRow` wiring that feeds its result into `decryptIndexDocCustomFields`. The
// underlying scope-precedence algorithm is unit-tested in `@open-mercato/shared`'s
// `custom-fields/kinds` and `encryption/indexDoc` suites; this exercises the engine's own
// glue — the `custom_field_defs` round trip, the per-query memoization, and each row being
// resolved against its OWN `organization_id` — through the public `query()` entrypoint, with
// the real (unmocked) encrypt/decrypt helpers so a wiring regression can't hide behind a mock.
describe('HybridQueryEngine custom-field kind resolution (#5968)', () => {
  const fixedKey = Buffer.alloc(32, 9).toString('base64')
  const kindService = withRequireWriteDek({
    isEnabled: () => true,
    getWriteDek: async () => ({ key: fixedKey }),
    getCurrentReadDek: async () => ({ key: fixedKey }), getReadDeks: async () => [{ key: fixedKey }],
  }) as any

  test("resolves each row's cf value by its own organization's definition, not a shared last-row-wins map", async () => {
    const encryptedForOrgA = await encryptCustomFieldValue('123', 'tenant-1', kindService, new Map())
    const encryptedForOrgB = await encryptCustomFieldValue('123', 'tenant-1', kindService, new Map())

    const db = createFakeKysely({
      baseTable: 'customer_entities',
      hasIndexAny: true,
      baseCount: 2,
      indexCount: 2,
      // Both organizations override the SAME key with different `kind`s — the exact
      // collision `custom_field_defs` allows with no unique constraint on (entity_id, key).
      customFieldDefs: [
        { entity_id: 'customers:customer_entity', key: 'code', kind: 'integer', organization_id: 'org-a', tenant_id: 'tenant-1' },
        { entity_id: 'customers:customer_entity', key: 'code', kind: 'text', organization_id: 'org-b', tenant_id: 'tenant-1' },
      ],
      rows: {
        customer_entities: [
          { id: 'row-a', tenant_id: 'tenant-1', organization_id: 'org-a', cf_code: encryptedForOrgA },
          { id: 'row-b', tenant_id: 'tenant-1', organization_id: 'org-b', cf_code: encryptedForOrgB },
        ],
      },
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }), undefined, () => kindService)

    const result = await engine.query('customers:customer_entity', {
      fields: ['id', 'cf:code'],
      includeCustomFields: true,
      tenantId: 'tenant-1',
      page: { page: 1, pageSize: 50 },
    })

    expect(fallback.query).not.toHaveBeenCalled()
    const byId = Object.fromEntries((result.items as any[]).map((item) => [item.id, item]))
    // org-a's field is `integer`: the stored string round-trips through JSON.parse.
    expect(byId['row-a'].cf_code).toBe(123)
    // org-b's field is `text` on the SAME key: it must stay the verbatim string rather than
    // borrowing org-a's `integer` kind from an order-dependent shared map.
    expect(byId['row-b'].cf_code).toBe('123')
  })

  test("falls back to the query's own organizationId when a row carries no organization_id column (re-review M1)", async () => {
    const encryptedForOrgA = await encryptCustomFieldValue('123', 'tenant-1', kindService, new Map())

    const db = createFakeKysely({
      baseTable: 'customer_entities',
      hasIndexAny: true,
      baseCount: 1,
      indexCount: 1,
      // Two organizations override the same key with colliding kinds — the ordering
      // ensures the lowest-priority/most-recently-updated definition would win if the
      // row's scope collapsed to "no organization" instead of falling back to the
      // query's own organizationId.
      customFieldDefs: [
        { entity_id: 'customers:customer_entity', key: 'code', kind: 'integer', organization_id: 'org-a', tenant_id: 'tenant-1', updated_at: '2026-01-01T00:00:00.000Z' },
        { entity_id: 'customers:customer_entity', key: 'code', kind: 'text', organization_id: 'org-b', tenant_id: 'tenant-1', updated_at: '2026-02-01T00:00:00.000Z' },
      ],
      rows: {
        customer_entities: [
          { id: 'row-a', tenant_id: 'tenant-1', cf_code: encryptedForOrgA },
        ],
      },
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }), undefined, () => kindService)

    // `fields` deliberately omits `organization_id`, so the fetched row carries no
    // organization scope of its own — only `opts.organizationId` (`fallbackOrgId`)
    // disambiguates which organization's `kind` definition applies.
    const result = await engine.query('customers:customer_entity', {
      fields: ['id', 'cf:code'],
      includeCustomFields: true,
      tenantId: 'tenant-1',
      organizationId: 'org-a',
      page: { page: 1, pageSize: 50 },
    })

    expect(fallback.query).not.toHaveBeenCalled()
    // org-a's field is `integer`: the stored string round-trips through JSON.parse.
    // Before the fallback fix this decrypted as the verbatim string "123", borrowing
    // org-b's `text` kind (or whichever definition sorted last) instead.
    expect((result.items[0] as any).cf_code).toBe(123)
  })

  test('a failing custom_field_defs lookup fails open and keeps the legacy no-kind decrypt behavior', async () => {
    const encrypted = await encryptCustomFieldValue('123', 'tenant-1', kindService, new Map())
    const db = createFakeKysely({
      baseTable: 'customer_entities',
      hasIndexAny: true,
      baseCount: 1,
      indexCount: 1,
      customFieldDefs: [
        { entity_id: 'customers:customer_entity', key: 'code', kind: 'text', organization_id: 'org-a', tenant_id: 'tenant-1' },
      ],
      rows: {
        customer_entities: [{ id: 'row-a', tenant_id: 'tenant-1', organization_id: 'org-a', cf_code: encrypted }],
      },
    })
    // Simulate the definitions lookup failing (e.g. a transient DB error) after the engine's
    // normal `custom_field_defs` handling would have run — `resolveCustomFieldKindIndex`
    // wraps that query in a try/catch and must degrade to the pre-fix, no-kind behavior.
    const originalSelectFrom = db.selectFrom.bind(db)
    ;(db as any).selectFrom = (table: string) => {
      if (String(table).split(/\s+as\s+/i)[0].trim() === 'custom_field_defs') {
        throw new Error('lookup failed')
      }
      return originalSelectFrom(table)
    }
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }), undefined, () => kindService)

    const result = await engine.query('customers:customer_entity', {
      fields: ['id', 'cf:code'],
      includeCustomFields: true,
      tenantId: 'tenant-1',
      page: { page: 1, pageSize: 50 },
    })

    expect(fallback.query).not.toHaveBeenCalled()
    // No kind resolved -> legacy JSON.parse fallback -> the stored "123" comes back as 123,
    // same as before this PR, rather than the request failing outright.
    expect((result.items[0] as any).cf_code).toBe(123)
  })
})

describe('sort direction coercion (#2704)', () => {
  const INJECTED_DIR = "asc, CASE WHEN (SELECT secret FROM vault) LIKE '%a%' THEN pg_sleep(2) ELSE 0 END"

  const serializeOrderBys = (db: any): string => {
    const orderByArgs = (db._chains as ChainLog[]).flatMap((chain) => chain.orderBys).flat()
    expect(orderByArgs.length).toBeGreaterThan(0)
    return JSON.stringify(orderByArgs.map((arg: any) =>
      typeof arg?.toOperationNode === 'function' ? arg.toOperationNode() : arg,
    ))
  }

  test('coerceSortDirection only ever returns asc or desc', () => {
    expect(coerceSortDirection(SortDir.Asc)).toBe(SortDir.Asc)
    expect(coerceSortDirection(SortDir.Desc)).toBe(SortDir.Desc)
    expect(coerceSortDirection('DESC')).toBe(SortDir.Desc)
    expect(coerceSortDirection(undefined)).toBe(SortDir.Asc)
    expect(coerceSortDirection(null)).toBe(SortDir.Asc)
    expect(coerceSortDirection(INJECTED_DIR)).toBe(SortDir.Asc)
  })

  test('hybrid cf sort never inlines an attacker-controlled direction', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 5, indexCount: 5 })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))

    await engine.query('example:todo', {
      fields: ['id', 'cf:priority'],
      includeCustomFields: true,
      organizationId: 'org1',
      tenantId: 't1',
      sort: [{ field: 'cf:priority', dir: INJECTED_DIR as SortDir }],
    })

    expect(fallback.query).not.toHaveBeenCalled()
    const serialized = serializeOrderBys(db)
    expect(serialized).not.toContain('pg_sleep')
    expect(serialized).not.toContain('vault')
  })

  test('custom entity doc sort never inlines an attacker-controlled direction', async () => {
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: false,
      baseCount: 0,
      indexCount: 0,
      rows: { custom_entities_storage: [] },
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent }))
    jest.spyOn(engine as any, 'isCustomEntity').mockResolvedValue(true)

    await engine.query('example:custom_thing', {
      fields: ['id', 'title'],
      organizationId: 'org1',
      tenantId: 't1',
      sort: [{ field: 'title', dir: INJECTED_DIR as SortDir }],
    })

    expect(fallback.query).not.toHaveBeenCalled()
    const serialized = serializeOrderBys(db)
    expect(serialized).not.toContain('pg_sleep')
    expect(serialized).not.toContain('vault')
  })
})

describe('HybridQueryEngine custom-entity classification (#2939)', () => {
  test('stray doc-storage rows must not reroute a table-backed ORM entity away from its base table', async () => {
    const db = createFakeKysely({
      baseTable: 'customer_deals',
      hasIndexAny: false,
      baseCount: 282,
      indexCount: 0,
      customFieldKeys: {},
      rows: { custom_entities_storage: [{ entity_id: 'stray-doc-record' }] },
    })
    const em = buildEmWithOrmMetadata(db, { CustomerDeal: 'customer_deals' })
    const fallback = { query: jest.fn() }
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent: jest.fn() }))

    await expect((engine as any).isCustomEntity('customers:customer_deal')).resolves.toBe(false)

    await engine.query('customers:customer_deal', {
      fields: ['id', 'title', 'pipeline_stage_id'],
      includeCustomFields: true,
      organizationIds: ['org1'],
      tenantId: 't1',
    })

    const chains = db._chains as ChainLog[]
    expect(chains.some((chain) => chain.table === 'customer_deals')).toBe(true)
  })

  test('an active custom_entities registration row must not reroute a table-backed ORM entity away from its base table', async () => {
    // Regression for the read-path asymmetry: isCustomEntity used to probe `custom_entities`
    // FIRST and treat any active row as "doc storage", AHEAD of ORM-table resolution. An
    // active overlay/registration row for an ORM-backed system id therefore hijacked every
    // list/detail read of the whole entity type into the (empty) doc-storage table — the
    // #2939 failure mode reachable via a metadata overlay alone. The ORM-backed guard now
    // runs first, so the row is ignored for classification.
    const db = createFakeKysely({
      baseTable: 'customer_deals',
      hasIndexAny: false,
      baseCount: 282,
      indexCount: 0,
      customFieldKeys: {},
      rows: {
        custom_entities: [{ id: 'overlay-1' }],
        custom_entities_storage: [{ entity_id: 'stray-doc-record' }],
      },
    })
    const em = buildEmWithOrmMetadata(db, { CustomerDeal: 'customer_deals' })
    const fallback = { query: jest.fn() }
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent: jest.fn() }))

    await expect((engine as any).isCustomEntity('customers:customer_deal')).resolves.toBe(false)

    await engine.query('customers:customer_deal', {
      fields: ['id', 'title', 'pipeline_stage_id'],
      includeCustomFields: true,
      organizationIds: ['org1'],
      tenantId: 't1',
    })

    const chains = db._chains as ChainLog[]
    expect(chains.some((chain) => chain.table === 'customer_deals')).toBe(true)
    expect(chains.some((chain) => chain.table === 'custom_entities_storage' && chain.selects.length > 0)).toBe(false)
  })

  test('a genuinely custom entity (no ORM table) with an active registration still routes to doc storage', async () => {
    // Guards against the reorder over-reaching: an id that is NOT ORM-backed must still
    // classify as custom when it has an active `custom_entities` registration row.
    const db = createFakeKysely({
      baseTable: 'unused',
      hasIndexAny: false,
      baseCount: 0,
      indexCount: 0,
      customFieldKeys: {},
      rows: { custom_entities: [{ id: 'reg-1' }] },
    })
    const em = buildEmWithOrmMetadata(db, {})
    const fallback = { query: jest.fn() }
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent: jest.fn() }))

    await expect((engine as any).isCustomEntity('example:custom_thing')).resolves.toBe(true)
  })

  test('module-declared custom entities without an ORM table keep doc-storage routing (read/write symmetry)', async () => {
    const db = createFakeKysely({
      baseTable: 'unused',
      hasIndexAny: false,
      baseCount: 0,
      indexCount: 0,
      customFieldKeys: {},
      rows: { custom_entities_storage: [{ entity_id: 'calendar-record' }] },
    })
    const em = buildEmWithOrmMetadata(db, {})
    const fallback = { query: jest.fn() }
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent: jest.fn() }))

    await expect((engine as any).isCustomEntity('example:calendar_entity')).resolves.toBe(true)
  })

  test('forceCustomEntityStorage routes a dual-declared id to doc storage (entities records surface)', async () => {
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: false,
      baseCount: 0,
      indexCount: 0,
      customFieldKeys: {},
      rows: { custom_entities_storage: [{ entity_id: 'todo-doc-record' }] },
    })
    const em = buildEmWithOrmMetadata(db, { Todo: 'todos' })
    const fallback = { query: jest.fn() }
    const engine = new HybridQueryEngine(em, fallback as any, () => ({ emitEvent: jest.fn() }))

    await engine.query('example:todo', {
      fields: ['id', 'title'],
      organizationIds: ['org1'],
      tenantId: 't1',
      forceCustomEntityStorage: true,
    })

    const chains = db._chains as ChainLog[]
    expect(chains.some((chain) => chain.table === 'custom_entities_storage' && chain.selects.length > 0)).toBe(true)
    expect(chains.some((chain) => chain.table === 'todos')).toBe(false)
  })

  describe('search_tokens coverage probe (#4723)', () => {
    type ChainRecordingDb = { _chains: ChainLog[] }

    const countProbes = (db: ChainRecordingDb): number =>
      db._chains.filter((chain) => chain.table === 'search_tokens').length

    const buildDb = (): ChainRecordingDb => createFakeKysely({
      baseTable: 'todos', hasIndexAny: true, baseCount: 10, indexCount: 10, customFieldKeys: {},
    })

    const buildCustomEntityDb = (): ChainRecordingDb => createFakeKysely({
      baseTable: 'unused',
      hasIndexAny: false,
      baseCount: 0,
      indexCount: 0,
      customFieldKeys: {},
      rows: { custom_entities_storage: [{ entity_id: 'record-1' }] },
    })

    const buildHybridEngine = (em: EntityManager): HybridQueryEngine =>
      new HybridQueryEngine(em, new BasicQueryEngine(em))

    test('is skipped when the query carries no like/ilike filter', async () => {
      const db = buildDb()
      const engine = buildHybridEngine(buildEm(db))

      await engine.query('example:todo', {
        fields: ['id'],
        organizationId: 'org1',
        tenantId: 't1',
        filters: [{ field: 'is_done', op: 'eq', value: false }],
      })

      expect(countProbes(db)).toBe(0)
    })

    test('still runs when the query actually searches', async () => {
      const db = buildDb()
      const engine = buildHybridEngine(buildEm(db))

      await engine.query('example:todo', {
        fields: ['id'],
        organizationId: 'org1',
        tenantId: 't1',
        filters: [{ field: 'title', op: 'ilike', value: '%abc%' }],
      })

      expect(countProbes(db)).toBeGreaterThan(0)
    })

    test('is skipped on the custom-entity storage path without a like/ilike filter', async () => {
      const db = buildCustomEntityDb()
      const engine = buildHybridEngine(buildEmWithOrmMetadata(db, {}))

      await engine.query('example:calendar_entity', {
        fields: ['id'],
        organizationIds: ['org1'],
        tenantId: 't1',
        filters: [{ field: 'is_active', op: 'eq', value: true }],
      })

      expect(countProbes(db)).toBe(0)
    })

    test('still runs on the custom-entity storage path when the query searches', async () => {
      const db = buildCustomEntityDb()
      const engine = buildHybridEngine(buildEmWithOrmMetadata(db, {}))

      await engine.query('example:calendar_entity', {
        fields: ['id'],
        organizationIds: ['org1'],
        tenantId: 't1',
        filters: [{ field: 'title', op: 'ilike', value: '%abc%' }],
      })

      expect(countProbes(db)).toBeGreaterThan(0)
    })

    test('probes each joined-source entity once even when several filters hit the same source', async () => {
      const db = buildDb()
      const engine = buildHybridEngine(buildEm(db))

      await engine.query('example:todo', {
        fields: ['id'],
        organizationId: 'org1',
        tenantId: 't1',
        filters: [
          { field: 'title', op: 'ilike', value: '%abc%' },
          { field: 'description', op: 'ilike', value: '%def%' },
        ],
      })

      expect(countProbes(db)).toBe(1)
    })

    test('a join-only search probes the joined entity without probing the base source', async () => {
      const db = createFakeKysely({
        baseTable: 'todos',
        hasIndexAny: true,
        baseCount: 10,
        indexCount: 10,
        customFieldKeys: {},
        columns: [{ table_name: 'users', column_name: 'display_name' }, { table_name: 'todos', column_name: 'tenant_id' }],
      })
      const engine = buildHybridEngine(buildEm(db))

      await engine.query('example:todo', {
        fields: ['id'],
        organizationId: 'org1',
        tenantId: 't1',
        joins: [{
          alias: 'assignee',
          entityId: 'auth:user',
          from: { field: 'assignee_id' },
          to: { field: 'id' },
        }],
        filters: [{ field: 'assignee.display_name', op: 'ilike', value: '%abc%' }],
      })

      expect(countProbes(db)).toBe(1)
      const tokenProbe = (db._chains as ChainLog[]).find((chain) => chain.table === 'search_tokens')
      expect(tokenProbe?.wheres).toContainEqual(['entity_type', '=', 'auth:user'])
    })
  })
})

describe('doc-field null equality (issue #4841)', () => {
  const serializeWheres = (db: any, table: string): string[] =>
    (db._chains as ChainLog[])
      .filter((chain) => chain.table === table)
      .flatMap((chain) => chain.wheres as any[])
      .map((entry: any) =>
        JSON.stringify(entry, (_key, inner) =>
          inner && typeof inner.toOperationNode === 'function' ? inner.toOperationNode() : inner,
        ),
      )
      .filter((serialized: string) => serialized.includes('->>'))

  // The synthetic base table declares neither `started_at` nor `ended_at`, so both
  // filters resolve against entity_indexes.doc instead of a real column — this
  // covers the doc path only; entities with physical timestamp columns take the
  // already-null-safe base-column path.
  const runFilters = async (filters: Record<string, unknown>) => {
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 5,
      indexCount: 5,
      columns: [
        { table_name: 'todos', column_name: 'id' },
        { table_name: 'todos', column_name: 'tenant_id' },
        { table_name: 'todos', column_name: 'organization_id' },
        { table_name: 'todos', column_name: 'deleted_at' },
      ],
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const engine = new HybridQueryEngine(em, fallback as any, () => null)

    await engine.query('example:todo', {
      fields: ['id'],
      organizationId: 'org1',
      tenantId: 't1',
      filters,
    })

    return serializeWheres(db, 'todos')
  }

  test('doc-backed null filters compile to null-safe doc predicates', async () => {
    const predicates = await runFilters({ started_at: { $ne: null }, ended_at: null })

    expect(predicates.length).toBeGreaterThan(0)
    const combined = predicates.join('\n')
    // `(doc ->> 'ended_at') = NULL` and `<> NULL` are never TRUE, which silently
    // emptied the active-timer lookup instead of narrowing it.
    expect(combined).toContain('is null')
    expect(combined).toContain('is not null')
    expect(combined).not.toContain('<>')
    expect(predicates.some((sql: string) => / = /.test(sql))).toBe(false)
  })

  test('non-null doc comparisons keep using the equality operators', async () => {
    const predicates = await runFilters({ ended_at: '2026-01-01' })

    expect(predicates.some((sql: string) => / = /.test(sql))).toBe(true)
    expect(predicates.join('\n')).not.toContain('is null')
  })

  // Boundary pin: entities whose filtered fields ARE physical columns (like
  // staff_time_entries.started_at/ended_at) never reach the doc builders — the
  // base-column path emits the null-safe predicates on its own.
  test('physical-column null filters take the base-column path, not the doc path', async () => {
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 5,
      indexCount: 5,
      columns: [
        { table_name: 'todos', column_name: 'id' },
        { table_name: 'todos', column_name: 'tenant_id' },
        { table_name: 'todos', column_name: 'organization_id' },
        { table_name: 'todos', column_name: 'deleted_at' },
        { table_name: 'todos', column_name: 'started_at' },
        { table_name: 'todos', column_name: 'ended_at' },
      ],
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const engine = new HybridQueryEngine(em, fallback as any, () => null)

    await engine.query('example:todo', {
      fields: ['id'],
      organizationId: 'org1',
      tenantId: 't1',
      filters: { started_at: { $ne: null }, ended_at: null },
    })

    expect(serializeWheres(db, 'todos')).toHaveLength(0)
    const columnWheres = (db._chains as ChainLog[])
      .filter((chain) => chain.table === 'todos')
      .flatMap((chain) => chain.wheres as any[])
    expect(columnWheres).toContainEqual(['b.started_at', 'is not', null])
    expect(columnWheres).toContainEqual(['b.ended_at', 'is', null])
  })

  // Custom-field values are doc-backed too, so the cf: filter builders need the
  // same null handling — an unset cf must be findable with `$eq: null`.
  const runCfFilters = async (
    filters: Record<string, unknown>,
    authorizedCustomFields?: Readonly<Record<string, readonly string[]>>,
    fixture: { fields?: string[]; nativeColumns?: string[] } = {},
  ) => {
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 5,
      indexCount: 5,
      ...(fixture.nativeColumns && {
        columns: fixture.nativeColumns.map((column_name) => ({ table_name: 'todos', column_name })),
      }),
    })
    const em = buildEm(db)
    const fallback = { query: jest.fn() }
    const engine = new HybridQueryEngine(em, fallback as any, () => null)

    await engine.query('example:todo', {
      fields: fixture.fields ?? ['id', 'cf:priority'],
      includeCustomFields: true,
      organizationId: 'org1',
      tenantId: 't1',
      filters,
      authorizedCustomFields,
    })

    // Since #5039 every cf leaf is applied as an expression callback so that OR groups
    // can combine it with base-column leaves; replaying the callback against a recording
    // ExpressionBuilder recovers the same predicate this assertion always read.
    const eb: any = (column: any, op: any, value: any) => ({ kind: 'cmp', column, op, value })
    eb.and = (parts: any[]) => ({ kind: 'and', parts })
    eb.or = (parts: any[]) => ({ kind: 'or', parts })
    eb.exists = (sub: any) => ({ kind: 'exists', sub })
    eb.ref = (name: string) => ({ kind: 'ref', name })
    eb.val = (value: any) => ({ kind: 'val', value })

    return (db._chains as ChainLog[])
      .flatMap((chain) => chain.wheres as any[])
      .map((entry: any) => (Array.isArray(entry) && entry.length === 1 && typeof entry[0] === 'function' ? entry[0](eb) : entry))
      .map((entry: any) =>
        JSON.stringify(entry, (_key, inner) =>
          inner && typeof inner.toOperationNode === 'function' ? inner.toOperationNode() : inner,
        ),
      )
      .filter((serialized: string) => typeof serialized === 'string' && serialized.includes('->>'))
  }

  test('an unset custom field is matched with is null rather than = null', async () => {
    const predicates = await runCfFilters({ 'cf:priority': null })

    expect(predicates.length).toBeGreaterThan(0)
    const combined = predicates.join('\n')
    expect(combined).toContain('is null')
    // `@> '[null]'::jsonb` cannot match an absent value, so the eq-null branch
    // must not fall back to the array-contains form.
    expect(combined).not.toContain('@>')
  })

  test('registered custom filters read only the custom-field namespace', async () => {
    const predicates = await runCfFilters({ 'cf:priority': 'standard' }, { 'example:todo': ['priority'] })
    const combined = predicates.join('\n')

    expect(combined).toContain('"value":"cf:priority"')
    expect(combined).toContain('"value":"standard"')
    expect(combined).not.toContain('"value":"priority"')
  })

  test('a custom field named like a native column never reads the native document key', async () => {
    const predicates = await runCfFilters(
      { 'cf:priority': 'standard', 'cf:severity': 'high' },
      undefined,
      {
        fields: ['id', 'cf:priority', 'cf:severity'],
        nativeColumns: ['id', 'tenant_id', 'organization_id', 'deleted_at', 'priority'],
      },
    )
    const combined = predicates.join('\n')

    expect(combined).toContain('"value":"cf:priority"')
    expect(combined).not.toContain('"value":"priority"')
    expect(combined).toContain('"value":"cf:severity"')
    expect(combined).toContain('"value":"severity"')
  })

  test('a set custom field is matched with is not null rather than <> null', async () => {
    const predicates = await runCfFilters({ 'cf:priority': { $ne: null } })

    expect(predicates.join('\n')).toContain('is not null')
    expect(predicates.join('\n')).not.toContain('<>')
  })
})

describe('HybridQueryEngine custom-field leaves inside an $or group (#5039)', () => {
  // The fake builder stores `.where()` arguments verbatim, so an expression-callback
  // stays opaque. Replaying it against a recording ExpressionBuilder is what makes the
  // OR structure assertable — the same trick the shared engine's tests use.
  const replayWhereCallbacks = (db: any, table: string): any[] => {
    const eb: any = (column: any, op: any, value: any) => ({ kind: 'cmp', column, op, value })
    eb.and = (parts: any[]) => ({ kind: 'and', parts })
    eb.or = (parts: any[]) => ({ kind: 'or', parts })
    eb.not = (part: any) => ({ kind: 'not', part })
    eb.exists = (sub: any) => ({ kind: 'exists', sub })
    eb.val = (value: any) => ({ kind: 'val', value })
    eb.ref = (name: string) => ({ kind: 'ref', name })
    return (db._chains as ChainLog[])
      .filter((chain) => chain.table === table)
      .flatMap((chain) => chain.wheres as any[])
      .filter((entry: any) => Array.isArray(entry) && entry.length === 1 && typeof entry[0] === 'function')
      .map((entry: any) => entry[0](eb))
  }

  const serialize = (node: unknown): string =>
    JSON.stringify(node, (_key, inner) =>
      inner && typeof inner.toOperationNode === 'function' ? inner.toOperationNode() : inner,
    )

  const runQuery = async (filters: Record<string, unknown>) => {
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 5,
      indexCount: 5,
      columns: [
        { table_name: 'todos', column_name: 'id' },
        { table_name: 'todos', column_name: 'tenant_id' },
        { table_name: 'todos', column_name: 'organization_id' },
        { table_name: 'todos', column_name: 'deleted_at' },
        { table_name: 'todos', column_name: 'status' },
      ],
    })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as any)

    await engine.query('example:todo', {
      fields: ['id', 'cf:priority'],
      includeCustomFields: true,
      organizationId: 'org1',
      tenantId: 't1',
      filters,
    })
    return db
  }

  test('two cf values joined by $or compile to a single OR of two disjuncts', async () => {
    const db = await runQuery({
      $or: [{ 'cf:priority': 'high' }, { 'cf:priority': 'low' }],
    })

    // Before the fix both leaves were applied as separate `.where()` calls, so the SQL
    // asked for priority = 'high' AND priority = 'low' and matched nothing.
    const orNodes = replayWhereCallbacks(db, 'todos').filter((node) => node?.kind === 'or')
    const grouped = orNodes.find((node) => node.parts.length === 2 && serialize(node).includes('high') && serialize(node).includes('low'))
    expect(grouped).toBeTruthy()
  })

  test('a base column OR a cf value unites both legs in one disjunction', async () => {
    const db = await runQuery({
      $or: [{ status: 'open' }, { 'cf:priority': 'high' }],
    })

    const orNodes = replayWhereCallbacks(db, 'todos').filter((node) => node?.kind === 'or')
    const grouped = orNodes.find((node) => node.parts.length === 2)
    expect(grouped).toBeTruthy()
    const serialized = serialize(grouped)
    expect(serialized).toContain('open')
    expect(serialized).toContain('high')
  })

  test('an ungrouped cf filter is still applied on its own, outside any OR', async () => {
    const db = await runQuery({ 'cf:priority': 'high' })

    const nodes = replayWhereCallbacks(db, 'todos')
    // The eq branch itself is an OR (text match OR array containment); what must not
    // appear is a two-disjunct group, because there is only one condition.
    const groupedDisjunction = nodes.find((node) => node?.kind === 'or' && node.parts.length === 2 && node.parts.every((part: any) => part?.kind === 'or'))
    expect(groupedDisjunction).toBeFalsy()
    expect(nodes.some((node) => serialize(node).includes('high'))).toBe(true)
  })
})

describe('HybridQueryEngine cf filter operator coverage (#5039)', () => {
  // `cfFilterHasPredicate` decides, without an ExpressionBuilder, whether
  // `buildCfFilterExpression` will produce anything. The two must agree: if the switch
  // grows an operator and the operator set does not, OR-grouped leaves using it get
  // silently dropped. This pins them together.
  const SUPPORTED_OPS = ['eq', 'ne', 'in', 'nin', 'like', 'ilike', 'exists', 'gt', 'gte', 'lt', 'lte'] as const

  // A cf predicate always reads the doc as text, so `->>` in the serialized WHERE is a
  // reliable marker that one was emitted. Callback-form wheres are replayed against a
  // recording ExpressionBuilder so the eq/in branches (which wrap themselves in an OR)
  // are visible too.
  const cfPredicatesFor = async (op: string, value: unknown): Promise<string[]> => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 5, indexCount: 5 })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as any)
    await engine.query('example:todo', {
      fields: ['id', 'cf:priority'],
      includeCustomFields: true,
      organizationId: 'org1',
      tenantId: 't1',
      filters: [{ field: 'cf:priority', op: op as any, value }],
    })
    const eb: any = (column: any, cmpOp: any, cmpValue: any) => ({ kind: 'cmp', column, op: cmpOp, value: cmpValue })
    eb.and = (parts: any[]) => ({ kind: 'and', parts })
    eb.or = (parts: any[]) => ({ kind: 'or', parts })
    eb.exists = (sub: any) => ({ kind: 'exists', sub })
    eb.ref = (name: string) => ({ kind: 'ref', name })
    eb.val = (value_: any) => ({ kind: 'val', value: value_ })
    return (db._chains as ChainLog[])
      .flatMap((chain) => chain.wheres as any[])
      .map((entry: any) => (Array.isArray(entry) && entry.length === 1 && typeof entry[0] === 'function' ? entry[0](eb) : entry))
      .map((node: unknown) => JSON.stringify(node, (_key, inner) =>
        inner && typeof inner.toOperationNode === 'function' ? inner.toOperationNode() : inner,
      ))
      .filter((serialized: string) => typeof serialized === 'string' && serialized.includes('->>'))
  }

  test.each(SUPPORTED_OPS)('operator %s compiles to a custom-field predicate', async (op) => {
    const value = op === 'in' || op === 'nin' ? ['high'] : op === 'exists' ? true : 'high'
    const predicates = await cfPredicatesFor(op, value)
    expect(predicates.length).toBeGreaterThan(0)
  })

  test('rejects an unsupported custom-field operator before building a predicate', async () => {
    await expect(cfPredicatesFor('regex', 'high')).rejects.toBeInstanceOf(TypeError)
  })
})

describe('HybridQueryEngine like/ilike routing by column encryption (applyColumnFilter)', () => {
  // Unit-level: applyColumnFilter is called directly with a recording builder, and
  // buildSearchTokensSub is spied, so these cases pin the routing decision itself without
  // standing up the full query() scaffolding.
  const { sql } = require('kysely')

  function makeEngine() {
    const engine = new HybridQueryEngine({} as any, { query: jest.fn() } as any)
    const tokensSpy = jest
      .spyOn(engine as any, 'buildSearchTokensSub')
      .mockReturnValue({ __sub: true } as any)
    return { engine, tokensSpy }
  }

  function makeBuilder() {
    const wheres: any[] = []
    const eb: any = {
      or: (parts: any[]) => ({ __or: parts }),
      exists: (sub: any) => ({ __exists: sub }),
    }
    const q: any = {
      where: (...args: any[]) => {
        if (args.length === 1 && typeof args[0] === 'function') {
          wheres.push({ callback: args[0](eb) })
        } else {
          wheres.push({ args })
        }
        return q
      },
    }
    return { q, wheres }
  }

  // Mirrors query(): with OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS on, `encryptedFields` and
  // `knownEncryptedFields` are the same resolved map.
  const runtime = (encryptedFields: Set<string> | null | undefined) => ({
    enabled: true,
    config: { enabled: true, minTokenLength: 3, enablePartials: true, hashAlgorithm: 'sha256' as const, storeRawTokens: false, blocklistedFields: [], useIlikeForNonEncryptedFields: encryptedFields != null },
    tenantId: 't1',
    organizationScope: null,
    searchSources: [{ entity: 'customers:customer_entity', recordIdColumn: 'b.id' }],
    mintAlias: () => 'st_0',
    encryptedFields,
    knownEncryptedFields: encryptedFields,
    entity: 'customers:customer_entity',
    field: 'display_name',
    recordIdColumn: 'b.id',
  })

  // The default: OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS off, so `encryptedFields` stays null
  // and only `knownEncryptedFields` carries the resolved map.
  const defaultRuntime = (knownEncryptedFields: Set<string> | null) => ({
    ...runtime(undefined),
    config: { ...runtime(undefined).config, useIlikeForNonEncryptedFields: false },
    encryptedFields: null,
    knownEncryptedFields,
  })

  const isSqlFalse = (node: any) =>
    JSON.stringify(node.toOperationNode()) === JSON.stringify(sql`false`.toOperationNode())

  test('a plaintext column keeps exact ILIKE when the gate has resolved a set', () => {
    const { engine, tokensSpy } = makeEngine()
    const { q, wheres } = makeBuilder()
    ;(engine as any).applyColumnFilter(q, 'b.display_name', { field: 'display_name', op: 'ilike', value: '%avision%' }, runtime(new Set(['other_column'])))
    expect(tokensSpy).not.toHaveBeenCalled()
    expect(wheres).toEqual([{ args: ['b.display_name', 'ilike', '%avision%'] }])
  })

  test('an encrypted column still routes through tokens, matching across name shapes', () => {
    // The map declares camelCase; the filter carries the snake_case column name.
    const { engine, tokensSpy } = makeEngine()
    const { q } = makeBuilder()
    ;(engine as any).applyColumnFilter(q, 'b.display_name', { field: 'display_name', op: 'ilike', value: '%avision%' }, runtime(new Set(['displayName'])))
    expect(tokensSpy).toHaveBeenCalled()
  })

  test('an untokenizable term on a KNOWN-encrypted column matches nothing, not everything', () => {
    const { engine, tokensSpy } = makeEngine()
    const { q, wheres } = makeBuilder()
    ;(engine as any).applyColumnFilter(q, 'b.display_name', { field: 'display_name', op: 'ilike', value: 'ZK' }, runtime(new Set(['display_name'])))
    expect(tokensSpy).not.toHaveBeenCalled()
    expect(wheres).toHaveLength(1)
    expect(JSON.stringify(wheres[0].args[0].toOperationNode())).toEqual(JSON.stringify(sql`false`.toOperationNode()))
  })

  test('with a nullish encrypted set (gate off / custom-entity / resolution failure) legacy semantics hold', () => {
    const { engine, tokensSpy } = makeEngine()
    const { q, wheres } = makeBuilder()
    // Tokenizable term: the rewrite still fires.
    ;(engine as any).applyColumnFilter(q, 'b.display_name', { field: 'display_name', op: 'ilike', value: '%avision%' }, runtime(undefined))
    expect(tokensSpy).toHaveBeenCalled()
    // Untokenizable term: the predicate is dropped, NOT failed closed.
    const before = wheres.length
    ;(engine as any).applyColumnFilter(q, 'b.display_name', { field: 'display_name', op: 'ilike', value: 'ZK' }, runtime(undefined))
    expect(wheres).toHaveLength(before)
  })

  test('buildBaseFilterExpression: untokenizable OR-leaf is false only for KNOWN-encrypted columns', () => {
    const { engine } = makeEngine()
    const eb: any = { or: (parts: any[]) => ({ __or: parts }), exists: (sub: any) => ({ __exists: sub }) }
    const resolveBase = (f: string) => f
    const qualify = (c: string) => `b.${c}`
    const known = (engine as any).buildBaseFilterExpression(eb, { field: 'display_name', op: 'ilike', value: 'ZK' }, resolveBase, qualify, 'customers:customer_entity', { ...runtime(new Set(['display_name'])) })
    const legacy = (engine as any).buildBaseFilterExpression(eb, { field: 'display_name', op: 'ilike', value: 'ZK' }, resolveBase, qualify, 'customers:customer_entity', { ...runtime(undefined) })
    expect(JSON.stringify(known.toOperationNode())).toEqual(JSON.stringify(sql`false`.toOperationNode()))
    expect(JSON.stringify(legacy.toOperationNode())).toEqual(JSON.stringify(sql`true`.toOperationNode()))
  })

  // #11748: with the opt-in flag OFF (the default) `encryptedFields` is null, and a term too short
  // to tokenize used to drop the predicate -- the list returned every record.
  test('default config: an untokenizable term on a KNOWN-encrypted column matches nothing (#11748)', () => {
    const { engine, tokensSpy } = makeEngine()
    const { q, wheres } = makeBuilder()
    ;(engine as any).applyColumnFilter(q, 'b.display_name', { field: 'display_name', op: 'ilike', value: '%zx%' }, defaultRuntime(new Set(['displayName'])))
    expect(tokensSpy).not.toHaveBeenCalled()
    expect(wheres).toHaveLength(1)
    expect(isSqlFalse(wheres[0].args[0])).toBe(true)
  })

  test('default config: an untokenizable term on a KNOWN-plaintext column still filters by containment (#11748)', () => {
    const { engine, tokensSpy } = makeEngine()
    const { q, wheres } = makeBuilder()
    ;(engine as any).applyColumnFilter(q, 'b.display_name', { field: 'display_name', op: 'ilike', value: '%zx%' }, defaultRuntime(new Set(['other_column'])))
    expect(tokensSpy).not.toHaveBeenCalled()
    expect(wheres).toHaveLength(1)
    expect(isSqlFalse(wheres[0].args[0])).toBe(false)
    expect(JSON.stringify(wheres[0].args[0].toOperationNode())).toContain('%zx%')
  })

  test('default config: an $or of search leaves drops the encrypted ones and keeps the plaintext ones (#11748)', () => {
    const { engine } = makeEngine()
    const eb: any = { or: (parts: any[]) => ({ __or: parts }), exists: (sub: any) => ({ __exists: sub }) }
    const build = (field: string) => (engine as any).buildBaseFilterExpression(
      eb, { field, op: 'ilike', value: '%zx%' }, (f: string) => f, (c: string) => `b.${c}`,
      'customers:customer_entity', defaultRuntime(new Set(['display_name', 'primary_email'])),
    )
    expect(isSqlFalse(build('display_name'))).toBe(true)
    expect(isSqlFalse(build('primary_email'))).toBe(true)
    const plaintext = build('status')
    expect(isSqlFalse(plaintext)).toBe(false)
    expect(JSON.stringify(plaintext.toOperationNode())).toContain('%zx%')
  })

  test('default config: an unknown encryption map keeps the legacy predicate-skipping behavior', () => {
    const { engine } = makeEngine()
    const { q, wheres } = makeBuilder()
    ;(engine as any).applyColumnFilter(q, 'b.display_name', { field: 'display_name', op: 'ilike', value: '%zx%' }, defaultRuntime(null))
    expect(wheres).toHaveLength(0)
  })

  test('an untokenizable term on a KNOWN-encrypted doc field matches nothing (#11748)', () => {
    const { engine } = makeEngine()
    const { q, wheres } = makeBuilder()
    ;(engine as any).applyIndexDocFilterFromAlias(q, 'ei', 'customers:customer_entity', 'display_name', 'ilike', '%zx%', 'b.id', defaultRuntime(new Set(['display_name'])))
    expect(wheres).toHaveLength(1)
    expect(isSqlFalse(wheres[0].args[0])).toBe(true)
  })

  const cfRuntime = (encryptedCustomFieldKeys: Set<string> | null) => ({ ...defaultRuntime(null), encryptedCustomFieldKeys })

  test.each([
    ['unknown', null],
    ['known-encrypted', new Set(['nickname'])],
  ])('an untokenizable search term on a custom field whose encryption is %s compiles to false (#11748)', (_label, keys) => {
    const { engine } = makeEngine()
    const eb: any = { or: (parts: any[]) => ({ __or: parts }), exists: (sub: any) => ({ __exists: sub }) }
    const sources = [{ alias: 'ei', entityId: 'customers:customer_entity', recordIdColumn: 'b.id' }]
    const search = cfRuntime(keys)
    expect((engine as any).cfFilterHasPredicate('ilike', '%zx%', sources, search)).toBe(true)
    expect(isSqlFalse((engine as any).buildCfFilterExpression(eb, 'cf:nickname', 'ilike', '%zx%', sources, search))).toBe(true)
    const { q, wheres } = makeBuilder()
    ;(engine as any).applyCfFilterFromAlias(q, 'ce', 'example:thing', 'cf:nickname', 'ilike', '%zx%', search)
    expect(wheres).toHaveLength(1)
    expect(isSqlFalse(wheres[0].args[0])).toBe(true)
  })

  test.each([
    ['encryption is off', new Set<string>()],
    ['only another custom field is encrypted', new Set(['secret'])],
  ])('an untokenizable search term on a known-plaintext custom field falls back to ILIKE on its doc value when %s (#11748)', (_label, keys) => {
    const { engine } = makeEngine()
    const eb: any = { or: (parts: any[]) => ({ __or: parts }), exists: (sub: any) => ({ __exists: sub }) }
    const sources = [{ alias: 'ei', entityId: 'customers:customer_entity', recordIdColumn: 'b.id' }]
    const search = cfRuntime(keys)
    const expression = (engine as any).buildCfFilterExpression(eb, 'cf:nickname', 'ilike', '%zx%', sources, search)
    expect(isSqlFalse(expression)).toBe(false)
    const compiled = JSON.stringify(expression.toOperationNode())
    expect(compiled).toContain('ilike')
    expect(compiled).toContain('%zx%')
    const { q, wheres } = makeBuilder()
    ;(engine as any).applyCfFilterFromAlias(q, 'ce', 'example:thing', 'cf:nickname', 'ilike', '%zx%', search)
    expect(wheres).toHaveLength(1)
    expect(isSqlFalse(wheres[0].args[0])).toBe(false)
    expect(JSON.stringify(wheres[0].args[0].toOperationNode())).toContain('%zx%')
  })

  test('custom-field encryption is read from the definitions, and treated as unknown when they cannot be read (#11748)', async () => {
    const { engine } = makeEngine()
    const previous = process.env.TENANT_DATA_ENCRYPTION
    try {
      process.env.TENANT_DATA_ENCRYPTION = 'true'
      ;(engine as any).resolveCustomFieldDefs = jest.fn().mockResolvedValue([
        { entityId: 'customers:customer_entity', key: 'secret', kind: 'text', organizationId: null, tenantId: 't1', configJson: { encrypted: true }, updatedAt: null },
        { entityId: 'customers:customer_entity', key: 'nickname', kind: 'text', organizationId: null, tenantId: 't1', configJson: {}, updatedAt: null },
      ])
      expect(await (engine as any).resolveEncryptedCustomFieldKeys(['customers:customer_entity'], 't1')).toEqual(new Set(['secret']))
      ;(engine as any).resolveCustomFieldDefs = jest.fn().mockRejectedValue(new Error('db down'))
      expect(await (engine as any).resolveEncryptedCustomFieldKeys(['customers:customer_entity'], 't1')).toBeNull()
      process.env.TENANT_DATA_ENCRYPTION = 'false'
      expect(await (engine as any).resolveEncryptedCustomFieldKeys(['customers:customer_entity'], 't1')).toEqual(new Set())
    } finally {
      if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previous
    }
  })

  // #5803 regression guard. The token subquery required every token to be present in any order,
  // so `?search=Warehouse <stamp>` matched `Warehouse A <stamp>` -- behavior TC-RESO-009 pins.
  // A single verbatim `ILIKE '%Warehouse <stamp>%'` cannot match across the `A `, so a plaintext
  // column taken off the token path has to AND one containment predicate per word instead.
  test('a multi-word term on a plaintext column ANDs one containment predicate per word', () => {
    const { engine, tokensSpy } = makeEngine()
    const { q, wheres } = makeBuilder()
    ;(engine as any).applyColumnFilter(q, 'b.display_name', { field: 'display_name', op: 'ilike', value: '%Warehouse 1757%' }, runtime(new Set(['other_column'])))
    expect(tokensSpy).not.toHaveBeenCalled()
    expect(wheres).toEqual([
      { args: ['b.display_name', 'ilike', '%Warehouse%'] },
      { args: ['b.display_name', 'ilike', '%1757%'] },
    ])
  })

  test('buildBaseFilterExpression: a multi-word OR-leaf on a plaintext column ANDs its words too', () => {
    // `?search=` reaches the engine as an OR group across searchable columns, so the expression
    // path -- not just the builder path above -- is what the reported grid actually hits.
    const { engine } = makeEngine()
    const eb: any = Object.assign(
      (column: string, op: string, value: string) => ({ __cmp: [column, op, value] }),
      {
        or: (parts: any[]) => ({ __or: parts }),
        and: (parts: any[]) => ({ __and: parts }),
        exists: (sub: any) => ({ __exists: sub }),
      },
    )
    const expression = (engine as any).buildBaseFilterExpression(
      eb,
      { field: 'display_name', op: 'ilike', value: '%Warehouse 1757%' },
      (field: string) => field,
      (column: string) => `b.${column}`,
      'customers:customer_entity',
      { ...runtime(new Set(['other_column'])) },
    )
    expect(expression).toEqual({
      __and: [
        { __cmp: ['b.display_name', 'ilike', '%Warehouse%'] },
        { __cmp: ['b.display_name', 'ilike', '%1757%'] },
      ],
    })
  })

  test('buildBaseFilterExpression: a single-word OR-leaf reaches SQL exactly as declared', () => {
    // The #5803 reproduction itself: `%2026-08%` must not be reinterpreted, or the exact period
    // cannot come back at all.
    const { engine } = makeEngine()
    const eb: any = Object.assign(
      (column: string, op: string, value: string) => ({ __cmp: [column, op, value] }),
      {
        or: (parts: any[]) => ({ __or: parts }),
        and: (parts: any[]) => ({ __and: parts }),
        exists: (sub: any) => ({ __exists: sub }),
      },
    )
    const expression = (engine as any).buildBaseFilterExpression(
      eb,
      { field: 'period_code', op: 'ilike', value: '%2026-08%' },
      (field: string) => field,
      (column: string) => `b.${column}`,
      'accounting:accounting_period',
      { ...runtime(new Set(['other_column'])), field: 'period_code' },
    )
    expect(expression).toEqual({ __cmp: ['b.period_code', 'ilike', '%2026-08%'] })
  })
})

describe('HybridQueryEngine like/ilike routing default (#5383, #5803)', () => {
  // The unit-level suite above injects `encryptedFields` directly, so it pins how the runtime is
  // USED but not whether the runtime gets a resolved set in the first place. That decision lives
  // behind `searchConfig.useIlikeForNonEncryptedFields` in `query()`, and the hybrid engine is the
  // one the app actually resolves (`query_index/di.ts`) -- the engine #5803 was reported against.
  // Without a query()-level case the default could regress here while the shared-engine and
  // config suites both stayed green. The switch itself stays off by default per #5383, so the
  // "unset" case pins the legacy rewrite-everything behavior and the "true" case pins what a
  // deployment gets by opting in ahead of that follow-up.
  const originalFlag = process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS

  beforeEach(() => {
    clearEncryptedLikeFieldsCache()
    delete process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
  })

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS
    else process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = originalFlag
  })

  const buildEngine = (baseTable = 'todos') => {
    const fields = baseTable === 'phone_calls'
      ? ['external_call_id', 'external_conversation_id', 'provider_key']
      : ['title']
    const columns = ['id', 'tenant_id', 'organization_id', 'deleted_at', ...fields]
      .map((columnName) => ({ table_name: baseTable, column_name: columnName }))
    const db = createFakeKysely({
      baseTable, hasIndexAny: true, baseCount: 10, indexCount: 10, customFieldKeys: {}, columns,
    })
    const em = buildEmWithOrmMetadata(db, { PhoneCall: 'phone_calls', Todo: 'todos' })
    const readEncryptedFieldNames = jest.fn().mockResolvedValue([])
    const engine = new HybridQueryEngine(
      em,
      new BasicQueryEngine(em),
      undefined,
      undefined,
      () => ({ getEncryptedFieldNames: readEncryptedFieldNames }) as any,
    )
    jest.spyOn(engine as any, 'searchAvailability').mockReturnValue({
      staticEnabled: async () => true,
      hasTokens: async () => true,
      anySourceHasTokens: async () => true,
    })
    return { db, engine, readEncryptedFieldNames }
  }

  // `2026-08` tokenizes to {202, 2026} -- exactly the set `2026-01` produces -- so reaching the
  // token path at all is what made the reported list search answer with the wrong period.
  const search = (engine: HybridQueryEngine) => engine.query('example:todo', {
    fields: ['id'],
    organizationId: 'org1',
    tenantId: 't1',
    filters: [{ field: 'title', op: 'ilike', value: '%2026-08%' }],
  } as any)

  // The gate reads the map with `ignoreRuntimeHealth` -- a column holds ciphertext even while the
  // KMS is down -- and no other caller of `getEncryptedFieldNames` passes that option, so it is the
  // signature that tells the gate's read apart from the decoration path's. With the switch unset the
  // map is still read, but only into `knownEncryptedFields`: `encryptedFields` stays null, so every
  // column keeps the token rewrite and plaintext columns get the containment narrowing on top
  // (pinned by the "plaintext narrowing" suite below).
  test('with the env var unset, query() keeps every column on tokens but resolves the map for narrowing', async () => {
    const { engine, readEncryptedFieldNames } = buildEngine()

    await search(engine)

    expect(readEncryptedFieldNames).toHaveBeenCalledWith(
      'example:todo', 't1', null, { ignoreRuntimeHealth: true },
    )
  })

  test('with the env var set to true, query() resolves the encryption map so plaintext columns keep ILIKE', async () => {
    process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = 'true'
    const { engine, readEncryptedFieldNames } = buildEngine()

    await search(engine)

    expect(readEncryptedFieldNames).toHaveBeenCalledWith(
      'example:todo', 't1', null, { ignoreRuntimeHealth: true },
    )
  })

  test('phone list data and count use literal ILIKE for plaintext IDs with the global flag unset', async () => {
    const previousConfigs = getSearchModuleConfigs()
    registerSearchModuleConfigs([phoneCallsSearchConfig])
    try {
      const { db, engine } = buildEngine('phone_calls')
      const pattern = '%provider\\_ref%'
      const fields = ['external_call_id', 'external_conversation_id', 'provider_key']

      await engine.query('phone_calls:phone_call', {
        fields: ['id'],
        organizationId: 'org1',
        tenantId: 't1',
        filters: { $or: fields.map((field) => ({ [field]: { $ilike: pattern } })) },
      })

      const builder = expressionBuilder<{ b: Record<string, string> }, 'b'>()
      const expected = builder.or(fields.map((field) => builder(`b.${field}`, 'ilike', pattern))).toOperationNode()
      const predicates: OperationNode[] = (db._chains as ChainLog[])
        .filter((chain) => chain.table === 'phone_calls')
        .flatMap((chain) => chain.wheres)
        .flatMap(([predicate]) => typeof predicate === 'function' ? [predicate(builder).toOperationNode()] : [])

      expect(predicates.filter((predicate) => predicate.kind === 'ParensNode')).toEqual([expected, expected])
    } finally {
      registerSearchModuleConfigs(previousConfigs)
      clearSearchFieldPolicyCache()
    }
  })
})

describe('HybridQueryEngine encrypted-search response diagnostics', () => {
  test('warns about encrypted base and joined equality filters while retaining SQL filtering', async () => {
    mockLogger.warn.mockClear()
    const db = createFakeKysely({
      baseTable: 'todos', hasIndexAny: true, baseCount: 0, indexCount: 0, customFieldKeys: {},
      columns: [
        { table_name: 'todos', column_name: 'id' },
        { table_name: 'todos', column_name: 'tenant_id' },
        { table_name: 'todos', column_name: 'notes' },
        { table_name: 'users', column_name: 'id' },
        { table_name: 'users', column_name: 'email' },
      ],
    })
    const em = buildEm(db)
    const service = {
      getEncryptedFieldNames: async (entity: string) => entity === 'example:todo' ? ['notes'] : ['email'],
      getEncryptedFieldNamesBatch: jest.fn(async (entities: readonly string[]) => new Map(
        entities.map((entity) => [entity, entity === 'example:todo' ? ['notes'] : ['email']] as const),
      )),
    }
    const fallback = new BasicQueryEngine(em)
    const fallbackQuery = jest.spyOn(fallback, 'query')
    const engine = new HybridQueryEngine(
      em, fallback, undefined, undefined, () => service as unknown as TenantDataEncryptionService,
    )
    const result = await engine.query('example:todo', {
      tenantId: 'synthetic-equality-tenant', fields: ['id'],
      joins: [{
        alias: 'assignee', table: 'users', entityId: 'auth:user',
        from: { field: 'id' }, to: { field: 'id' },
      }],
      filters: { notes: { $nin: ['synthetic-note'] }, 'assignee.email': { $eq: 'synthetic-email' } },
    })

    expect(fallbackQuery).not.toHaveBeenCalled()
    expect(service.getEncryptedFieldNamesBatch).toHaveBeenCalledTimes(1)
    expect(service.getEncryptedFieldNamesBatch).toHaveBeenCalledWith(['example:todo', 'auth:user'], 'synthetic-equality-tenant', null, { ignoreRuntimeHealth: true })
    expect(db._chains.filter(({ table }) => table === 'todos').flatMap(({ wheres }) => wheres))
      .toContainEqual(['b.notes', 'not in', ['synthetic-note']])
    expect(db._chains.some(({ table }) => table === 'search_tokens')).toBe(false)
    expect(result.meta?.ciphertextSearchWarnings).toBeUndefined()
    const warnings = mockLogger.warn.mock.calls
      .map(([, details]) => details)
      .filter((details) => details?.reason === 'equality-on-ciphertext')
    expect(warnings).toEqual([
      { entity: 'example:todo', field: 'notes', reason: 'equality-on-ciphertext', hint: expect.any(String) },
      { entity: 'auth:user', field: 'email', reason: 'equality-on-ciphertext', hint: expect.any(String) },
    ])
  })

  test.each([
    ['missing-base', 'development'],
    ['omit-automatic-scope', 'development'],
    ['no-index', 'development'],
    ['partial-index', 'development'],
    ['no-index', 'production'],
  ] as const)(
    'preserves fallback diagnostics after a replacement subscriber (%s, %s)',
    async (fallbackReason, environment) => {
      const originalEnvironment = process.env.NODE_ENV
      process.env.NODE_ENV = environment
      const db = createFakeKysely({
        baseTable: 'todos', hasIndexAny: fallbackReason !== 'no-index', baseCount: 2, indexCount: 1,
      })
      const em = buildEm(db)
      const service = { getEncryptedFieldNames: async () => ['notes'] }
      const basicEngine = new BasicQueryEngine(
        em, undefined,
        () => service as unknown as ReturnType<NonNullable<ConstructorParameters<typeof BasicQueryEngine>[2]>>,
      )
      const fallbackQuery = jest.spyOn(basicEngine, 'query')
      const engine = new HybridQueryEngine(em, basicEngine)
      if (fallbackReason === 'missing-base') {
        jest.spyOn(engine as unknown as { tableExists: (table: string) => Promise<boolean> }, 'tableExists').mockResolvedValue(false)
      }
      const replacement: QueryResult<Record<string, unknown>> = { items: [], page: 2, pageSize: 5, total: 0 }
      if (fallbackReason === 'missing-base') {
        replacement.meta = { listCountCapWarning: { entity: 'example:todo', cap: 10 } }
      }
      const subscriber = jest.fn(async () => ({ modifiedResult: replacement }))
      registerSyncSubscribers([{
        metadata: { event: 'example.todo.queried', sync: true, id: 'diagnostic-result-replacement' },
        handler: subscriber as unknown as SyncSubscriberEntry['handler'],
      }])
      try {
        const result = await engine.query('example:todo', {
          tenantId: 'private-fallback-tenant', organizationId: 'private-fallback-org',
          fields: ['id', 'cf:priority'], filters: { notes: { $ilike: '%private-fallback-search%' } },
          omitAutomaticTenantOrgScope: fallbackReason === 'omit-automatic-scope',
          skipAutoReindex: true, extensions: {},
        })
        expect(fallbackQuery).toHaveBeenCalledTimes(1)
        expect(subscriber).toHaveBeenCalledTimes(1)
        expect(result).toMatchObject({ items: [], page: 2, pageSize: 5, total: 0 })
        if (fallbackReason === 'missing-base') {
          expect(result.meta?.listCountCapWarning).toEqual({ entity: 'example:todo', cap: 10 })
        }
        if (environment === 'production') {
          expect(result.meta?.ciphertextSearchWarnings).toBeUndefined()
        } else {
          expect(result.meta?.ciphertextSearchWarnings).toEqual([{
            entity: 'example:todo', field: 'notes', reason: 'no-search-tokens',
            hint: expect.stringContaining('query_index'),
          }])
        }
        for (const privateValue of ['private-fallback-tenant', 'private-fallback-org', 'private-fallback-search']) {
          expect(JSON.stringify(result.meta ?? {})).not.toContain(privateValue)
        }
      } finally {
        registerSyncSubscribers([])
        process.env.NODE_ENV = originalEnvironment
      }
    },
  )

  test.each(['development', 'production'])('reports missing scoped tokens only outside production (%s)', async (environment) => {
    const originalEnvironment = process.env.NODE_ENV
    process.env.NODE_ENV = environment
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: true, baseCount: 0, indexCount: 0, customFieldKeys: {} })
    const em = buildEm(db)
    const service = { getEncryptedFieldNames: async () => ['notes'] }
    const engine = new HybridQueryEngine(
      em, new BasicQueryEngine(em), undefined, undefined,
      () => service as unknown as ReturnType<NonNullable<ConstructorParameters<typeof HybridQueryEngine>[4]>>,
    )
    const availability = engine as unknown as {
      searchAvailability: () => { staticEnabled: () => Promise<boolean>; hasTokens: () => Promise<boolean>; anySourceHasTokens: () => Promise<boolean> }
    }
    jest.spyOn(availability, 'searchAvailability').mockReturnValue({
      staticEnabled: async () => true, hasTokens: async () => false, anySourceHasTokens: async () => false,
    })
    try {
      for (const tenantId of ['diagnostic-tenant-a', 'diagnostic-tenant-b']) {
        const result = await engine.query('example:todo', {
          tenantId, organizationId: 'diagnostic-org', fields: ['id'],
          filters: { notes: { $ilike: '%private-search-term%' } },
        })
        if (environment === 'production') {
          expect(result.meta?.ciphertextSearchWarnings).toBeUndefined()
        } else {
          expect(result.meta?.ciphertextSearchWarnings).toEqual([{
            entity: 'example:todo', field: 'notes', reason: 'no-search-tokens',
            hint: expect.stringContaining('query_index'),
          }])
          expect(JSON.stringify(result.meta)).not.toContain('private-search-term')
          expect(JSON.stringify(result.meta)).not.toContain(tenantId)
        }
      }
    } finally {
      process.env.NODE_ENV = originalEnvironment
    }
  })
})

describe('HybridQueryEngine decrypt tenant binding (#5430)', () => {
  const buildEngine = (rows: any[], decryptEntityPayload: jest.Mock, service: Partial<TenantDataEncryptionService> = {}) => {
    const db = createFakeKysely({
      baseTable: 'users',
      hasIndexAny: true,
      baseCount: rows.length,
      indexCount: rows.length,
      rows: { users: rows },
      ...(service.createFieldDecryptor
        ? { columns: ['id', 'tenant_id', 'organization_id', 'name'].map((column_name) => ({ table_name: 'users', column_name })) }
        : {}),
    })
    return new HybridQueryEngine(
      buildEm(db),
      { query: jest.fn() } as any,
      () => ({ emitEvent: jest.fn().mockResolvedValue(undefined) }),
      undefined,
      () => ({ decryptEntityPayload, ...service }),
    )
  }

  test('returns ciphertext and never fetches a DEK when the row tenant contradicts the query tenant', async () => {
    const decryptEntityPayload = jest.fn(async () => ({ name: 'Alice Owner' }))
    const engine = buildEngine(
      [{ id: 'user-1', name: 'encrypted-name', tenant_id: 'tenant-b', organization_id: 'org1' }],
      decryptEntityPayload,
    )
    const result = await engine.query('auth:user', {
      fields: ['id', 'name'],
      tenantId: 'tenant-a',
      page: { page: 1, pageSize: 50 },
    })
    expect(decryptEntityPayload).not.toHaveBeenCalled()
    expect(result.items).toEqual([expect.objectContaining({ id: 'user-1', name: 'encrypted-name' })])
  })

  test('answers EncryptionUnavailableError when the row key lookup is unavailable, never the stored row (D32)', async () => {
    const driverError = new Error('driver down')
    const decryptEntityPayload = jest.fn(async () => {
      throw new EncryptionUnavailableError({ cause: driverError })
    })
    const engine = buildEngine(
      [{ id: 'user-1', name: 'encrypted-name', tenant_id: 'tenant-a', organization_id: 'org1' }],
      decryptEntityPayload,
    )
    const rejection = engine.query('auth:user', {
      fields: ['id', 'name'],
      tenantId: 'tenant-a',
      page: { page: 1, pageSize: 50 },
    })
    await expect(rejection).rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(rejection).rejects.toMatchObject({ status: 503, cause: driverError })
  })

  test('keeps the stored row when the decrypt fails for another cause', async () => {
    const decryptEntityPayload = jest.fn(async () => {
      throw new Error('unexpected payload')
    })
    const engine = buildEngine(
      [{ id: 'user-1', name: 'encrypted-name', tenant_id: 'tenant-a', organization_id: 'org1' }],
      decryptEntityPayload,
    )
    const result = await engine.query('auth:user', {
      fields: ['id', 'name'],
      tenantId: 'tenant-a',
      page: { page: 1, pageSize: 50 },
    })
    expect(result.items).toEqual([expect.objectContaining({ name: 'encrypted-name' })])
  })

  test('still decrypts a row whose tenant matches the query tenant', async () => {
    const decryptEntityPayload = jest.fn(async () => ({ name: 'Alice Owner' }))
    const engine = buildEngine(
      [{ id: 'user-1', name: 'encrypted-name', tenant_id: 'tenant-a', organization_id: 'org1' }],
      decryptEntityPayload,
    )
    const result = await engine.query('auth:user', {
      fields: ['id', 'name'],
      tenantId: 'tenant-a',
      page: { page: 1, pageSize: 50 },
    })
    expect(decryptEntityPayload).toHaveBeenCalledWith(
      'auth:user',
      expect.objectContaining({ id: 'user-1' }),
      'tenant-a',
      'org1',
      { em: expect.anything() },
    )
    expect(result.items).toEqual([expect.objectContaining({ name: 'Alice Owner' })])
  })

  test('a row with no tenant of its own still decrypts under the caller tenant', async () => {
    const decryptEntityPayload = jest.fn(async () => ({ name: 'Alice Owner' }))
    const engine = buildEngine([{ id: 'user-1', name: 'encrypted-name', tenant_id: null }], decryptEntityPayload)
    const result = await engine.query('auth:user', {
      fields: ['id', 'name'],
      tenantId: 'tenant-a',
      organizationId: 'org1',
      page: { page: 1, pageSize: 50 },
    })
    expect(decryptEntityPayload).toHaveBeenCalledWith(
      'auth:user',
      expect.objectContaining({ id: 'user-1' }),
      'tenant-a',
      'org1',
      { em: expect.anything() },
    )
    expect(result.items).toEqual([expect.objectContaining({ name: 'Alice Owner' })])
  })

  test('performs no DEK lookup at all when the query declines decryption', async () => {
    const decryptEntityPayload = jest.fn(async () => ({ name: 'Alice Owner' }))
    const engine = buildEngine(
      [{ id: 'user-1', name: 'encrypted-name', tenant_id: 'tenant-a', organization_id: 'org1' }],
      decryptEntityPayload,
    )
    const result = await engine.query('auth:user', {
      fields: ['id', 'name'],
      tenantId: 'tenant-a',
      decryptEncryptedFields: false,
      page: { page: 1, pageSize: 50 },
    })
    expect(decryptEntityPayload).not.toHaveBeenCalled()
    expect(result.items).toEqual([expect.objectContaining({ name: 'encrypted-name' })])
  })

  test('an explicit true still decrypts', async () => {
    const decryptEntityPayload = jest.fn(async () => ({ name: 'Alice Owner' }))
    const engine = buildEngine(
      [{ id: 'user-1', name: 'encrypted-name', tenant_id: 'tenant-a', organization_id: 'org1' }],
      decryptEntityPayload,
    )
    const result = await engine.query('auth:user', {
      fields: ['id', 'name'],
      tenantId: 'tenant-a',
      decryptEncryptedFields: true,
      page: { page: 1, pageSize: 50 },
    })
    expect(decryptEntityPayload).toHaveBeenCalledTimes(1)
    expect(result.items).toEqual([expect.objectContaining({ name: 'Alice Owner' })])
  })

  // A declined query must not take the plaintext-sort path: that path exists only to order rows by
  // decrypted values, so running it without decryption would scan the whole candidate set and then
  // order by ciphertext. The gate therefore sits on `getEncryptionService()`, upstream of the sort
  // resolution — this mirrors the BasicQueryEngine case so a regression that moved it downstream is
  // caught in both engines rather than only in `packages/shared`.
  test('a declined query resolves no encrypted sort fields and never scans for a plaintext sort', async () => {
    const plaintextById: Record<string, string> = { '1': 'Bravo', '2': 'Alpha' }
    const buildSortFixture = () => {
      const db = createFakeKysely({
        baseTable: 'customer_entities',
        hasIndexAny: true,
        baseCount: 2,
        indexCount: 2,
        columns: [
          { table_name: 'customer_entities', column_name: 'id' },
          { table_name: 'customer_entities', column_name: 'tenant_id' },
          { table_name: 'customer_entities', column_name: 'organization_id' },
          { table_name: 'customer_entities', column_name: 'deleted_at' },
          { table_name: 'customer_entities', column_name: 'display_name' },
        ],
        rows: {
          customer_entities: [
            { id: '1', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-b' },
            { id: '2', tenant_id: 't1', organization_id: 'org1', display_name: 'cipher-a' },
          ],
        },
      })
      const decryptEntityPayload = jest.fn(async (_entityId: unknown, payload: Record<string, unknown>) => ({
        display_name: plaintextById[String(payload.id)],
      }))
      const engine = new HybridQueryEngine(
        buildEm(db),
        { query: jest.fn() } as any,
        () => ({ emitEvent: jest.fn().mockResolvedValue(undefined) }),
        undefined,
        () => ({
          isEnabled: () => true,
          getEncryptedFieldNames: async () => ['display_name'],
          decryptEntityPayload,
        }),
      )
      return { engine, decryptEntityPayload }
    }
    const queryOpts = {
      fields: ['id', 'display_name'],
      organizationId: 'org1',
      tenantId: 't1',
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    }

    const declined = buildSortFixture()
    const declinedResult = await declined.engine.query('customers:customer_entity', {
      ...queryOpts,
      decryptEncryptedFields: false,
    })
    expect(declined.decryptEntityPayload).not.toHaveBeenCalled()
    // Rows come back in the order the database produced them: no candidate scan, no in-memory sort.
    expect(declinedResult.items.map((item: any) => item.display_name)).toEqual(['cipher-b', 'cipher-a'])

    // Control: the same fixture DOES take the plaintext-sort path when decryption is allowed, so
    // the assertions above cannot pass vacuously.
    const allowed = buildSortFixture()
    const allowedResult = await allowed.engine.query('customers:customer_entity', queryOpts)
    expect(allowed.decryptEntityPayload).toHaveBeenCalled()
    expect(allowedResult.items.map((item: any) => item.display_name)).toEqual(['Alpha', 'Bravo'])
  })

  // The decision reads the row's own tenant_id, which a caller-supplied `fields` list omits. The
  // engine widens the projection to carry it and strips it back out of the response.
  test('the sort-candidate scan decrypts each row under its own scope and never opens a refused row (#11486)', async () => {
    mockLogger.warn.mockClear()
    const opened: Array<[string | null | undefined, string | null | undefined, unknown]> = []
    const engine = buildEngine(
      [
        { id: 'user-1', name: 'cipher-1', tenant_id: 'tenant-a', organization_id: 'org1' },
        { id: 'user-2', name: 'cipher-2', tenant_id: 'tenant-a', organization_id: 'org2' },
        { id: 'user-3', name: 'cipher-3', tenant_id: 'tenant-b', organization_id: 'org1' },
      ],
      jest.fn(async () => ({ name: 'PLAINTEXT' })),
      {
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['name'],
        createFieldDecryptor: async (_entityId, tenantId, organizationId) => ({
          decrypt: (payload) => {
            opened.push([tenantId, organizationId, payload.id])
            return { payload: { name: 'PLAINTEXT' }, needsSlowPath: false }
          },
        }),
      },
    )
    const result = await engine.query<{ id: string; name: string }>('auth:user', {
      fields: ['id', 'name'],
      tenantId: 'tenant-a',
      sort: [{ field: 'name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 50 },
    })
    expect(opened).toEqual([['tenant-a', 'org1', 'user-1'], ['tenant-a', 'org2', 'user-2']])
    expect(result.items.find((item) => item.id === 'user-3')?.name).toBe('cipher-3')
    const refusals = mockLogger.warn.mock.calls.filter(([message]) => message === DECRYPT_REFUSAL_LOG_MESSAGE)
    expect(refusals).toHaveLength(1)
    expect(refusals[0][1]).toMatchObject({ refusedRows: 1, rowTenantIds: ['tenant-b'] })
  })

  test('the sort-candidate scan answers EncryptionUnavailableError for a candidate outside the page (#11486)', async () => {
    const decryptEntityPayload = jest.fn(async () => ({ name: 'PLAINTEXT' }))
    const engine = buildEngine(
      Array.from({ length: 8 }, (_, index) => ({ id: `user-${index}`, name: `cipher-${index}`, tenant_id: 'tenant-a', organization_id: 'org1' })),
      decryptEntityPayload,
      {
        isEnabled: () => true,
        getEncryptedFieldNames: async () => ['name'],
        createFieldDecryptor: async () => ({
          decrypt: (payload) => {
            if (payload.id === 'user-7') throw new EncryptionUnavailableError()
            return { payload: { name: `Name ${payload.id}` }, needsSlowPath: false }
          },
        }),
      },
    )
    await expect(engine.query('auth:user', {
      fields: ['id', 'name'],
      tenantId: 'tenant-a',
      sort: [{ field: 'name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 2 },
    })).rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(decryptEntityPayload).not.toHaveBeenCalled()
  })

  test('a projection without tenant_id still refuses a foreign-tenant row and hides the column', async () => {
    const decryptEntityPayload = jest.fn(async () => ({ name: 'Alice Owner' }))
    const engine = buildEngine(
      [{ id: 'user-1', name: 'encrypted-name', tenant_id: 'tenant-b', organization_id: 'org1' }],
      decryptEntityPayload,
    )
    const result = await engine.query('auth:user', {
      fields: ['id', 'name', 'organization_id'],
      tenantId: 'tenant-a',
      page: { page: 1, pageSize: 50 },
    })
    expect(decryptEntityPayload).not.toHaveBeenCalled()
    expect(Object.prototype.hasOwnProperty.call(result.items[0], 'tenant_id')).toBe(false)
    expect((result.items[0] as any).organization_id).toBe('org1')
  })

  test('a caller that asked for tenant_id still gets it back', async () => {
    const decryptEntityPayload = jest.fn(async () => ({ name: 'Alice Owner' }))
    const engine = buildEngine(
      [{ id: 'user-1', name: 'encrypted-name', tenant_id: 'tenant-a', organization_id: 'org1' }],
      decryptEntityPayload,
    )
    const result = await engine.query('auth:user', {
      fields: ['id', 'name', 'tenant_id'],
      tenantId: 'tenant-a',
      page: { page: 1, pageSize: 50 },
    })
    expect((result.items[0] as any).tenant_id).toBe('tenant-a')
  })

  // A declined query decrypts nothing, so a scope mismatch on it is not a refusal — warning about
  // one would be noise, and the basic engine already returns before resolving the scope.
  test('a declined query emits no decrypt-refusal warning', async () => {
    mockLogger.warn.mockClear()
    const decryptEntityPayload = jest.fn(async () => ({ name: 'Alice Owner' }))
    const engine = buildEngine(
      [{ id: 'user-1', name: 'encrypted-name', tenant_id: 'tenant-b', organization_id: 'org1' }],
      decryptEntityPayload,
    )
    await engine.query('auth:user', {
      fields: ['id', 'name'],
      tenantId: 'tenant-a',
      decryptEncryptedFields: false,
      page: { page: 1, pageSize: 50 },
    })
    expect(decryptEntityPayload).not.toHaveBeenCalled()
    expect(
      mockLogger.warn.mock.calls.filter(([message]) => message === DECRYPT_REFUSAL_LOG_MESSAGE),
    ).toHaveLength(0)
  })

  test('a refused row keeps its cf: custom-field values encrypted too', async () => {
    const decryptEntityPayload = jest.fn(async () => ({ name: 'Alice Owner' }))
    const engine = buildEngine(
      [{ id: 'user-1', name: 'encrypted-name', tenant_id: 'tenant-b', 'cf:priority': 'enc:v1:cipher-priority' }],
      decryptEntityPayload,
    )
    const result = await engine.query('auth:user', {
      fields: ['id', 'name', 'cf:priority'],
      includeCustomFields: true,
      tenantId: 'tenant-a',
      page: { page: 1, pageSize: 50 },
    })
    expect(decryptEntityPayload).not.toHaveBeenCalled()
    expect((result.items[0] as any)['cf:priority']).toBe('enc:v1:cipher-priority')
  })
})


test('HybridQueryEngine shares joined overlap metadata across request engines and refreshes expired entries', async () => {
  const originalTtl = process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MS
  process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MS = '1000'
  const db = createFakeKysely({
    baseTable: 'staff_team_members', hasIndexAny: true, baseCount: 1, indexCount: 1,
    customFieldKeys: {},
    columns: [
      { table_name: 'staff_team_members', column_name: 'id', data_type: 'uuid' },
      { table_name: 'staff_team_members', column_name: 'tenant_id', data_type: 'uuid' },
      { table_name: 'staff_member_labels', column_name: 'member_id', data_type: 'uuid' },
      { table_name: 'staff_member_labels', column_name: 'labels', data_type: 'jsonb' },
    ],
  })
  const query = async (database = db) => {
    const em = buildEmWithOrmMetadata(database, { StaffTeamMember: 'staff_team_members' })
    const engine = new HybridQueryEngine(em, new BasicQueryEngine(em, () => database))
    await engine.query('staff:staff_team_member', {
      fields: ['id'], tenantId: 'tenant-1', organizationId: 'org-1',
      joins: [{ alias: 'labels', table: 'staff_member_labels', from: { field: 'id' }, to: { field: 'member_id' } }],
      filters: [{ field: 'labels.labels', op: 'overlap', value: ['alpha'] }],
    })
  }
  const probes = () => (db._chains as ChainLog[])
    .filter((chain) => chain.table === 'information_schema.columns' && chain.selects.includes('data_type'))
  try {
    await query()
    await query()
    expect(probes()).toHaveLength(1)
    const expressions = (db._chains as ChainLog[]).flatMap((chain) => chain.wheres.flat() as unknown[])
      .filter((value): value is { toOperationNode: () => unknown } => !!value && typeof value === 'object' && 'toOperationNode' in value)
      .map((value) => JSON.stringify(value.toOperationNode())).join('\n')
    expect(expressions).toContain('?|')
    const otherDatabase = createFakeKysely({
      baseTable: 'staff_team_members', hasIndexAny: true, baseCount: 1, indexCount: 1,
      customFieldKeys: {},
      columns: [
        { table_name: 'staff_team_members', column_name: 'id', data_type: 'uuid' },
        { table_name: 'staff_team_members', column_name: 'tenant_id', data_type: 'uuid' },
        { table_name: 'staff_member_labels', column_name: 'member_id', data_type: 'uuid' },
        { table_name: 'staff_member_labels', column_name: 'labels', data_type: 'ARRAY' },
      ],
    })
    await query(otherDatabase)
    const otherChains = otherDatabase._chains as ChainLog[]
    expect(otherChains.filter((chain) => chain.table === 'information_schema.columns' && chain.selects.includes('data_type'))).toHaveLength(1)
    const otherExpressions = otherChains.flatMap((chain) => chain.wheres.flat() as unknown[])
      .filter((value): value is { toOperationNode: () => unknown } => !!value && typeof value === 'object' && 'toOperationNode' in value)
      .map((value) => JSON.stringify(value.toOperationNode())).join('\n')
    expect(otherExpressions).toContain('&&')
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 1001)
    try {
      await query()
      expect(probes()).toHaveLength(2)
    } finally {
      clock.mockRestore()
    }
  } finally {
    if (originalTtl === undefined) delete process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MS
    else process.env.OM_QUERY_COLUMN_EXISTS_CACHE_MS = originalTtl
  }
})

test('HybridQueryEngine query uses resolved JSONB role metadata and retains both all-of members (#7996)', async () => {
  const db = createFakeKysely({
    baseTable: 'staff_team_members', hasIndexAny: true, baseCount: 1, indexCount: 1,
    customFieldKeys: { 'staff:staff_team_member': ['labels'] },
    columns: [
      { table_name: 'staff_team_members', column_name: 'id', data_type: 'uuid' },
      { table_name: 'staff_team_members', column_name: 'tenant_id', data_type: 'uuid' },
      { table_name: 'staff_team_members', column_name: 'organization_id', data_type: 'uuid' },
      { table_name: 'staff_team_members', column_name: 'deleted_at', data_type: 'timestamp' },
      { table_name: 'staff_team_members', column_name: 'role_ids', data_type: 'jsonb' },
    ],
  })
  const em = buildEmWithOrmMetadata(db, { StaffTeamMember: 'staff_team_members' })
  const engine = new HybridQueryEngine(em, new BasicQueryEngine(em, () => db))
  const tracked = engine as unknown as {
    applyCfFilterAcrossSources: (builder: unknown, field: string, op: string, value: unknown, ...rest: unknown[]) => unknown
  }
  const applyCustomField = jest.spyOn(tracked, 'applyCfFilterAcrossSources')
  await engine.query('staff:staff_team_member', {
    tenantId: 'tenant-1', organizationId: 'org-1', fields: ['id'],
    filters: { $and: [
      { role_ids: { $overlap: ['role-1'] } },
      { 'cf:labels': { $overlap: ['alpha'] } },
      { 'cf:labels': { $overlap: ['beta'] } },
    ] },
  })
  const chains = db._chains as ChainLog[]
  const sqlNodes = chains.filter((chain) => chain.table === 'staff_team_members')
    .flatMap((chain) => chain.wheres.flat() as unknown[])
    .filter((value): value is { toOperationNode: () => unknown } => !!value && typeof value === 'object' && 'toOperationNode' in value)
    .map((value) => JSON.stringify(value.toOperationNode())).join('\n')
  expect(sqlNodes).toContain('?|')
  expect(sqlNodes).not.toContain(' && ')
  expect(chains.filter((chain) => chain.table === 'information_schema.columns' && chain.selects.includes('data_type'))).toHaveLength(0)
  const applied = applyCustomField.mock.calls.map((call) => call.slice(1, 4))
  expect(applied).toEqual(expect.arrayContaining([
    ['cf:labels', 'overlap', ['alpha']], ['cf:labels', 'overlap', ['beta']],
  ]))
})

describe('HybridQueryEngine custom-document encryption (#7810)', () => {
  const entity = 'user:protected_documents'
  const tenant = 'document-tenant'
  const fixedKey = Buffer.alloc(32, 23).toString('base64')
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION
  const originalScanLimit = process.env.OM_ENCRYPTED_SORT_MAX_ROWS
  const originalSearch = process.env.OM_SEARCH_ENABLED

  const definition = (key: string, kind = 'text', organizationId: string | null = null) => ({
    entity_id: entity, key, kind, organization_id: organizationId, tenant_id: tenant,
    config_json: { encrypted: true }, updated_at: '2026-10-29T00:00:00Z',
  })

  function fixture(rows: Array<Record<string, unknown>>, definitions = [definition('code')], options: { missingKey?: boolean } = {}) {
    const getDek = jest.fn(async () => options.missingKey ? null : { tenantId: tenant, key: fixedKey, fetchedAt: 0 })
    const getReadDeks = jest.fn(async () => {
      const dek = await getDek()
      return dek ? [dek] : []
    })
    const service = withRequireWriteDek({ isEnabled: () => true, getReadDeks, getCurrentReadDek: getDek, getWriteDek: getDek }) as unknown as TenantDataEncryptionService
    const fallback = { query: jest.fn() }
    const db = createFakeKysely({
      baseTable: 'custom_entities_storage', hasIndexAny: false, baseCount: rows.length, indexCount: 0,
      customFieldKeys: { [entity]: definitions.map((field) => field.key) },
      customFieldDefs: definitions,
      rows: { custom_entities_storage: rows },
    })
    const engine = new HybridQueryEngine(buildEm(db), fallback as never, undefined, undefined, () => service)
    const seal = (value: unknown) => encryptCustomFieldValue(value, tenant, service, new Map())
    return { engine, service, getDek, fallback, db, seal }
  }

  function row(id: string, values: Record<string, unknown>, organizationId: string | null = 'org-a', rowTenant = tenant) {
    return { id, ...values, __om_ce_tenant_id: rowTenant, __om_ce_organization_id: organizationId }
  }

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.OM_SEARCH_ENABLED = 'off'
    delete process.env.OM_ENCRYPTED_SORT_MAX_ROWS
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    if (originalScanLimit === undefined) delete process.env.OM_ENCRYPTED_SORT_MAX_ROWS
    else process.env.OM_ENCRYPTED_SORT_MAX_ROWS = originalScanLimit
    if (originalSearch === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = originalSearch
  })

  test('decrypts bare and cf_ projections with real AES while preserving string kinds and arrays', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal, db, fallback } = fixture(rows, [definition('code'), definition('tags'), definition('enabled', 'boolean')])
    rows.push(row('doc-1', { code: await seal('123'), cf_tags: [await seal('true'), await seal('123'), null], cf_enabled: await seal(true) }))

    const result = await engine.query(entity, { fields: ['id', 'code', 'cf:tags', 'cf:enabled'], tenantId: tenant, forceCustomEntityStorage: true })

    expect(result.items).toEqual([{ id: 'doc-1', code: '123', cf_tags: ['true', '123', null], cf_enabled: true }])
    expect(fallback.query).not.toHaveBeenCalled()
    const selections = (db._chains as ChainLog[]).filter((chain) => chain.table === 'custom_entities_storage').flatMap((chain) => chain.selects.flat())
    expect(selections).toEqual(expect.arrayContaining(['ce.tenant_id as __om_ce_tenant_id', 'ce.organization_id as __om_ce_organization_id']))
  })

  describe('an encryption service that cannot list read keys', () => {
    const dek = { tenantId: tenant, key: fixedKey, fetchedAt: 0 }
    const reportError = jest.fn()
    let unregisterTelemetry: () => void = () => undefined

    function engineWith(service: Record<string, unknown>, rows: Array<Record<string, unknown>>, definitions = [definition('code')]) {
      const { db } = fixture(rows, definitions)
      return new HybridQueryEngine(buildEm(db), { query: jest.fn() } as never, undefined, undefined, () => service as never)
    }

    beforeEach(() => {
      mockLogger.error.mockClear()
      reportError.mockReset()
      unregisterTelemetry = registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    })

    afterEach(() => {
      unregisterTelemetry()
    })

    test.each([
      ['a bare field', { code: 'sealed' }, ['id', 'code']],
      ['a cf_ projection', { cf_code: 'sealed' }, ['id', 'cf:code']],
      ['a multi-value field', { code: ['sealed'] }, ['id', 'code']],
    ] as const)('fails the query instead of returning %s still sealed', async (_label, values, fields) => {
      const { seal } = fixture([])
      const ciphertext = await seal('123')
      const sealedValues = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Array.isArray(value) ? [ciphertext] : ciphertext]))
      const engine = engineWith({ isEnabled: () => true }, [row('doc-1', sealedValues)])

      await expect(engine.query(entity, { fields: [...fields], tenantId: tenant, forceCustomEntityStorage: true }))
        .rejects.toThrow('[internal] QueryEngine: tenantEncryptionService cannot open custom entity documents because it does not implement isEnabled() and either getReadDeks() or getDek()')

      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('does not implement isEnabled() and either getReadDeks() or getDek()'), { entity })
      expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'query_index',
        code: 'query_index.custom_entity_document_service_incompatible',
        attributes: { entity },
      })
    })

    test('opens sealed documents through a replacement that only implements getDek', async () => {
      const { seal } = fixture([])
      const engine = engineWith({ isEnabled: () => true, getDek: async () => dek }, [row('doc-1', { code: await seal('123') })])

      const result = await engine.query(entity, { fields: ['id', 'code'], tenantId: tenant, forceCustomEntityStorage: true })

      expect(result.items).toEqual([expect.objectContaining({ id: 'doc-1', code: '123' })])
      expect(reportError).not.toHaveBeenCalled()
    })

    test('logs and reports once for a page of sealed documents', async () => {
      const { seal } = fixture([])
      const rows = [row('doc-1', { code: await seal('1') }), row('doc-2', { code: await seal('2') }), row('doc-3', { code: await seal('3') })]
      const engine = engineWith({ isEnabled: () => true }, rows)

      await expect(engine.query(entity, { fields: ['id', 'code'], tenantId: tenant, forceCustomEntityStorage: true })).rejects.toThrow('does not implement isEnabled() and either getReadDeks() or getDek()')

      expect(reportError).toHaveBeenCalledTimes(1)
    })

    test('still fails the query when the telemetry sink throws', async () => {
      const { seal } = fixture([])
      reportError.mockImplementation(() => { throw new Error('sink down') })
      const engine = engineWith({ isEnabled: () => true }, [row('doc-1', { code: await seal('123') })])

      await expect(engine.query(entity, { fields: ['id', 'code'], tenantId: tenant, forceCustomEntityStorage: true })).rejects.toThrow('does not implement isEnabled() and either getReadDeks() or getDek()')
    })

    test('returns documents that hold no sealed value', async () => {
      const engine = engineWith({ isEnabled: () => true }, [row('doc-1', { code: 'plain', title: 'visible' })])

      const result = await engine.query(entity, { fields: ['id', 'code', 'title'], tenantId: tenant, forceCustomEntityStorage: true })

      expect(result.items).toEqual([{ id: 'doc-1', code: 'plain', title: 'visible' }])
      expect(reportError).not.toHaveBeenCalled()
    })

    test('decrypts through a getDek-only service even when it reports the KMS as unhealthy', async () => {
      const { seal } = fixture([])
      const ciphertext = await seal('123')
      const engine = engineWith({ isEnabled: () => false, getDek: async () => dek }, [row('doc-1', { code: ciphertext })])

      const result = await engine.query(entity, { fields: ['id', 'code'], tenantId: tenant, forceCustomEntityStorage: true })

      expect(result.items).toEqual([{ id: 'doc-1', code: '123' }])
      expect(reportError).not.toHaveBeenCalled()
    })

    test('leaves an envelope-shaped value of an unprotected field alone', async () => {
      const { seal } = fixture([])
      const ciphertext = await seal('123')
      const engine = engineWith({ isEnabled: () => true }, [row('doc-1', { code: 'plain', title: ciphertext })])

      const result = await engine.query(entity, { fields: ['id', 'code', 'title'], tenantId: tenant, forceCustomEntityStorage: true })

      expect(result.items).toEqual([{ id: 'doc-1', code: 'plain', title: ciphertext }])
    })
  })

  test('selects bare protected arrays as JSONB instead of converting their ciphertext entries to JSON text', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal, db } = fixture(rows, [definition('tags')])
    rows.push(row('doc-1', { tags: [await seal('first'), await seal('second')] }))
    const result = await engine.query(entity, { fields: ['id', 'tags'], tenantId: tenant, forceCustomEntityStorage: true })
    expect(result.items).toEqual([{ id: 'doc-1', tags: ['first', 'second'] }])
    const selections = (db._chains as ChainLog[]).filter((chain) => chain.table === 'custom_entities_storage').flatMap((chain) => chain.selects.flat())
    const selectedTags = selections.find((selection: unknown) => typeof selection === 'object' && selection !== null && 'alias' in selection && selection.alias === 'tags') as { toOperationNode(): { node: { sqlFragments: string[] } } } | undefined
    expect(selectedTags).toBeDefined()
    expect(selectedTags?.toOperationNode().node.sqlFragments.join('')).not.toContain('->>')
  })

  test('resolves same-key kinds against each document organization without exposing internal scope aliases', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows, [definition('code', 'integer', 'org-a'), definition('code', 'text', 'org-b')])
    rows.push(row('doc-a', { cf_code: await seal(123) }, 'org-a'), row('doc-b', { cf_code: await seal('123') }, 'org-b'))
    const result = await engine.query(entity, { fields: ['id', 'cf:code'], tenantId: tenant, forceCustomEntityStorage: true })
    expect(result.items).toEqual([{ id: 'doc-a', cf_code: 123 }, { id: 'doc-b', cf_code: '123' }])
  })

  test('refuses foreign-tenant decryption before any DEK lookup', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal, getDek } = fixture(rows)
    const ciphertext = await seal('foreign private value')
    rows.push(row('foreign-doc', { code: ciphertext }, 'org-a', 'foreign-tenant'))
    getDek.mockClear()
    const result = await engine.query(entity, { fields: ['id', 'code'], tenantId: tenant, forceCustomEntityStorage: true })
    expect(result.items).toEqual([{ id: 'foreign-doc', code: ciphertext }])
    expect(getDek).not.toHaveBeenCalled()
  })

  test('an explicit decryption opt-out keeps ciphertext and performs no DEK lookup', async () => {
    const { seal } = fixture([])
    const ciphertext = await seal('private')
    const { engine, getDek } = fixture([{ id: 'doc-1', code: ciphertext }])
    const result = await engine.query(entity, { fields: ['id', 'code'], tenantId: tenant, forceCustomEntityStorage: true, decryptEncryptedFields: false })
    expect(result.items).toEqual([{ id: 'doc-1', code: ciphertext }])
    expect(getDek).not.toHaveBeenCalled()
  })

  test('filters and sorts decrypted values before pagination and computes the matching total with no configured scan cap', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal, db } = fixture(rows, [definition('code'), definition('rank', 'integer')])
    rows.push(
      row('doc-1', { code: await seal('match'), rank: await seal(30) }),
      row('doc-2', { code: await seal('match'), rank: await seal(10) }),
      row('doc-3', { code: await seal('other'), rank: await seal(0) }),
      row('doc-4', { code: await seal('match'), rank: await seal(20) }),
    )
    const result = await engine.query(entity, {
      fields: ['id'], tenantId: tenant, forceCustomEntityStorage: true,
      filters: { code: 'match' }, sort: [{ field: 'rank', dir: SortDir.Asc }], page: { page: 2, pageSize: 1 },
    })
    expect(result).toMatchObject({ items: [{ id: 'doc-4' }], total: 3, page: 2, pageSize: 1 })
    const candidate = (db._chains as ChainLog[]).find((chain) => chain.table === 'custom_entities_storage' && chain.selects.some((selection: unknown) => selection === 'ce.entity_id as id'))
    expect(candidate?.offset).toBeNull()
    expect(candidate?.orderBys).toEqual([])
  })

  test('encrypted cf filters use decrypted aliases and do not send their plaintext predicate to SQL', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal, db } = fixture(rows)
    rows.push(row('match', { cf_code: await seal('private match') }), row('other', { cf_code: await seal('other') }))
    const result = await engine.query(entity, { fields: ['id', 'cf:code'], tenantId: tenant, forceCustomEntityStorage: true, filters: { cf_code: 'private match' } })
    expect(result.items).toEqual([{ id: 'match', cf_code: 'private match' }])
    expect(result.total).toBe(1)
    const candidate = (db._chains as ChainLog[]).find((chain) => chain.table === 'custom_entities_storage' && chain.selects.some((selection: unknown) => selection === 'ce.entity_id as id'))
    expect(candidate?.wheres.flat()).not.toContain('private match')
  })

  test.each([
    ['nonmatching', 'private value', true],
    ['matching case-insensitively', 'Private FOO value', false],
    ['empty string', '', true],
    ['null', null, false],
    ['missing', undefined, false],
    ['empty array', [], false],
    ['null-only array', [null], false],
    ['nonmatching array', ['private', 'other'], true],
    ['matching array', ['private', 'FOO'], false],
    ['nonmatching array with null', ['private', null], true],
  ] as const)('negated encrypted text handles %s values before pagination', async (_label, value, matches) => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows)
    const encrypted = Array.isArray(value)
      ? await Promise.all(value.map((entry) => entry == null ? entry : seal(entry)))
      : value == null ? value : await seal(value)
    rows.push(row('candidate', value === undefined ? {} : { cf_code: encrypted }))
    const result = await engine.query(entity, {
      fields: ['id', 'cf:code'], tenantId: tenant, forceCustomEntityStorage: true,
      filters: { 'cf:code': { $not: { $ilike: '%foo%' } } }, page: { page: 1, pageSize: 1 },
    })
    expect(result.items).toEqual(matches ? [{ id: 'candidate', cf_code: value }] : [])
    expect(result.total).toBe(matches ? 1 : 0)
  })

  test('negates the prepared pattern on bare encrypted document fields', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows)
    rows.push(row('match', { code: await seal('other') }), row('excluded', { code: await seal('FOO') }))
    const result = await engine.query(entity, {
      fields: ['id'], tenantId: tenant, forceCustomEntityStorage: true,
      filters: { code: { $not: { $ilike: '%foo%' } } },
    })
    expect(result.items).toEqual([{ id: 'match' }])
    expect(result.total).toBe(1)
  })

  test('preserves negated plaintext leaves in OR groups deferred by an encrypted field', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal, db } = fixture(rows)
    rows.push(
      row('encrypted-match', { code: await seal('private'), status: 'open' }),
      row('public-match', { code: await seal('other'), status: 'closed' }),
      row('excluded', { code: await seal('other'), status: 'OPEN' }),
      row('null', { code: await seal('other'), status: null }),
      row('missing', { code: await seal('other') }),
    )
    const result = await engine.query(entity, {
      fields: ['id'], tenantId: tenant, forceCustomEntityStorage: true,
      filters: { $or: [{ code: 'private' }, { status: { $not: { $ilike: '%open%' } } }] },
    })
    expect(result.items).toEqual([{ id: 'encrypted-match' }, { id: 'public-match' }])
    expect(result.total).toBe(2)
    const candidate = (db._chains as ChainLog[]).find((chain) => chain.table === 'custom_entities_storage' && chain.selects.some((selection: unknown) => selection === 'ce.entity_id as id'))
    expect(candidate?.wheres.flat().filter((predicate) => typeof predicate === 'function')).toHaveLength(0)
  })

  test('preserves negated encrypted leaves in mixed OR groups', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows)
    rows.push(
      row('encrypted-match', { code: await seal('other'), status: 'closed' }),
      row('public-match', { code: await seal('private'), status: 'open' }),
      row('excluded', { code: await seal('private'), status: 'closed' }),
    )
    const result = await engine.query(entity, {
      fields: ['id'], tenantId: tenant, forceCustomEntityStorage: true,
      filters: { $or: [{ code: { $not: { $ilike: '%private%' } } }, { status: 'open' }] },
    })
    expect(result.items).toEqual([{ id: 'encrypted-match' }, { id: 'public-match' }])
    expect(result.total).toBe(2)
  })

  test('preserves OR groups mixing encrypted and public fields while removing hidden comparison projections', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal, db } = fixture(rows)
    rows.push(
      row('encrypted-match', { code: await seal('private'), status: 'closed' }),
      row('public-match', { code: await seal('other'), status: 'open' }),
      row('neither', { code: await seal('other'), status: 'closed' }),
    )
    const result = await engine.query(entity, { fields: ['id'], tenantId: tenant, forceCustomEntityStorage: true, filters: { $or: [{ code: 'private' }, { status: 'open' }] } })
    expect(result.items).toEqual([{ id: 'encrypted-match' }, { id: 'public-match' }])
    expect(result.total).toBe(2)
    const candidate = (db._chains as ChainLog[]).find((chain) => chain.table === 'custom_entities_storage' && chain.selects.some((selection: unknown) => selection === 'ce.entity_id as id'))
    expect(candidate?.wheres.flat().filter((predicate) => typeof predicate === 'function')).toHaveLength(0)
  })

  test('does not re-evaluate common predicates already matched by SQL against document projections', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows)
    rows.push(row('match', { code: await seal('private') }))
    const result = await engine.query(entity, {
      fields: ['id'], tenantId: tenant, forceCustomEntityStorage: true,
      filters: { code: 'private', organization_id: { $in: ['org-a'] }, tags: { $overlap: ['red'] } },
    })
    expect(result.items).toEqual([{ id: 'match' }])
    expect(result.total).toBe(1)
  })

  test('selects storage metadata columns for deferred OR predicates', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal, db } = fixture(rows)
    rows.push(row('match', { code: await seal('other'), organization_id: 'org-a' }))
    const result = await engine.query(entity, {
      fields: ['id'], tenantId: tenant, forceCustomEntityStorage: true,
      filters: { $or: [{ code: 'private' }, { organization_id: 'org-a' }] },
    })
    expect(result.items).toEqual([{ id: 'match' }])
    const selections = (db._chains as ChainLog[]).filter((chain) => chain.table === 'custom_entities_storage').flatMap((chain) => chain.selects.flat())
    expect(selections).toContain('ce.organization_id as organization_id')
  })

  test('uses a hidden JSON projection for deferred public array comparisons and preserves requested text projections', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows)
    rows.push(row('match', { code: await seal('other'), tags: '["red", "blue"]', __om_ce_filter_0: ['red', 'blue'] }))
    const result = await engine.query(entity, {
      fields: ['id', 'tags'], tenantId: tenant, forceCustomEntityStorage: true,
      filters: { $or: [{ code: 'private' }, { tags: { $overlap: ['red'] } }] },
    })
    expect(result.items).toEqual([{ id: 'match', tags: '["red", "blue"]' }])
    expect(result.total).toBe(1)
  })

  test('rejects a candidate scan beyond the configured limit before key lookup', async () => {
    process.env.OM_ENCRYPTED_SORT_MAX_ROWS = '2'
    const { engine, getDek } = fixture([row('doc-1', { code: 'c' }), row('doc-2', { code: 'b' }), row('doc-3', { code: 'a' })])
    await expect(engine.query(entity, { fields: ['id', 'code'], tenantId: tenant, forceCustomEntityStorage: true, sort: [{ field: 'code', dir: SortDir.Asc }] })).rejects.toThrow('candidate row limit')
    expect(getDek).not.toHaveBeenCalled()
  })

  test('keeps legacy plaintext document queries readable', async () => {
    const { engine } = fixture([row('legacy', { code: '123' })])
    const result = await engine.query(entity, { fields: ['id', 'code'], tenantId: tenant, forceCustomEntityStorage: true })
    expect(result.items).toEqual([{ id: 'legacy', code: '123' }])
  })

  test('authoritative null organization scope selects the tenant-wide kind instead of the caller organization override', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows, [definition('code', 'integer'), definition('code', 'text', 'org-a')])
    rows.push(row('global-doc', { cf_code: await seal('123') }, null))
    const result = await engine.query(entity, { fields: ['id', 'cf:code'], tenantId: tenant, organizationId: 'org-a', forceCustomEntityStorage: true })
    expect(result.items).toEqual([{ id: 'global-doc', cf_code: 123 }])
  })

  test.each(['missing', 'wrong'] as const)('encrypted sort fails explicitly when the tenant key is %s', async (failure) => {
    const { seal } = fixture([])
    const ciphertext = await seal('private-sort-value')
    const { engine, getDek } = fixture([row('doc-1', { code: ciphertext })], [definition('code')], { missingKey: failure === 'missing' })
    if (failure === 'wrong') getDek.mockResolvedValue({ tenantId: tenant, key: Buffer.alloc(32, 37).toString('base64'), fetchedAt: 0 })
    await expect(engine.query(entity, {
      fields: ['id'], tenantId: tenant, forceCustomEntityStorage: true,
      sort: [{ field: 'code', dir: SortDir.Asc }],
    })).rejects.toThrow('Cannot compare custom entity ciphertext')
  })

  test.each([
    ['like', 'Al%a', 'Alpha', true],
    ['like', 'Al_ha', 'Alpha', true],
    ['like', 'Al_ha', 'Alha', false],
    ['like', '50\\%\\_done', '50%_done', true],
    ['like', '50\\%\\_done', '50xxdone', false],
    ['like', 'a.b', 'axb', false],
    ['ilike', 'AL%_', 'alpha', true],
    ['like', 'AL%_', 'alpha', false],
    ['ilike', '_', 'İ', true],
    ['ilike', '__', 'İ', false],
  ] as const)('encrypted %s pattern %s matches %s according to SQL wildcard semantics', async (operator, pattern, value, matches) => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows)
    rows.push(row('doc-1', { code: await seal(value) }))
    const result = await engine.query(entity, {
      fields: ['id'], tenantId: tenant, forceCustomEntityStorage: true,
      filters: [{ field: 'code', op: operator, value: pattern }],
    })
    expect(result.items).toEqual(matches ? [{ id: 'doc-1' }] : [])
    expect(result.total).toBe(matches ? 1 : 0)
  })

  test('adversarial encrypted LIKE wildcards finish without exponential regex backtracking', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows)
    rows.push(row('doc-1', { code: await seal('a'.repeat(200)) }))
    const result = await engine.query(entity, {
      fields: ['id'], tenantId: tenant, forceCustomEntityStorage: true,
      filters: [{ field: 'code', op: 'like', value: '%a'.repeat(14) + '%ab' }],
    })
    expect(result.items).toEqual([])
    expect(result.total).toBe(0)
  })

  test('shares a scan-local DEK cache and field descriptors across rows in a scanPlaintext query (#13739)', async () => {
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal, getDek } = fixture(rows, [definition('code')])
    for (let index = 12; index >= 1; index -= 1) {
      rows.push(row(`doc-${String(index).padStart(2, '0')}`, { code: await seal(`val-${String(index).padStart(2, '0')}`) }))
    }
    getDek.mockClear()

    let resolveKindsSpy: jest.Mock | null = null
    const originalFactory = customFieldKinds.createCustomFieldKindMapResolver
    const factorySpy = jest.spyOn(customFieldKinds, 'createCustomFieldKindMapResolver').mockImplementation((index) => {
      const inner = originalFactory(index)
      resolveKindsSpy = jest.fn((orgId, tenantId) => inner(orgId, tenantId))
      return resolveKindsSpy
    })

    try {
      const result = await engine.query(entity, {
        fields: ['id', 'code'],
        tenantId: tenant,
        forceCustomEntityStorage: true,
        sort: [{ field: 'code', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 20 },
      })

      expect(result.total).toBe(12)
      expect(result.items).toHaveLength(12)
      expect(result.items[0]).toEqual({ id: 'doc-01', code: 'val-01' })
      expect(result.items[11]).toEqual({ id: 'doc-12', code: 'val-12' })
      expect(getDek).toHaveBeenCalledTimes(1)
      expect(resolveKindsSpy).toHaveBeenCalledTimes(1)
    } finally {
      factorySpy.mockRestore()
    }
  })

  test('isolates cached field descriptors per (tenantId, organizationId) scope while keeping foreign-tenant rows sealed (#13739)', async () => {
    const rows: Array<Record<string, unknown>> = []
    const definitions = [
      definition('code', 'integer', 'org-a'),
      definition('code', 'text', 'org-b'),
      definition('tag', 'text', null),
    ]
    const { engine, seal, getDek } = fixture(rows, definitions)
    const foreignCiphertext = await seal('999')
    rows.push(
      row('a-1', { cf_code: await seal(123), tag: await seal('keep') }, 'org-a'),
      row('a-2', { cf_code: await seal(456), tag: await seal('keep') }, 'org-a'),
      row('b-1', { cf_code: await seal('123'), tag: await seal('keep') }, 'org-b'),
      row('b-2', { cf_code: await seal('456'), tag: await seal('keep') }, 'org-b'),
      // Legacy plaintext `tag` keeps `scanPlaintext` comparison legal while `cf_code` stays sealed under foreign-tenant refusal.
      row('foreign', { cf_code: foreignCiphertext, tag: 'keep' }, 'org-a', 'foreign-tenant'),
    )
    getDek.mockClear()

    let resolveKindsSpy: jest.Mock | null = null
    const originalFactory = customFieldKinds.createCustomFieldKindMapResolver
    const factorySpy = jest.spyOn(customFieldKinds, 'createCustomFieldKindMapResolver').mockImplementation((index) => {
      const inner = originalFactory(index)
      resolveKindsSpy = jest.fn((orgId, tenantId) => inner(orgId, tenantId))
      return resolveKindsSpy
    })

    try {
      const result = await engine.query(entity, {
        fields: ['id', 'cf:code'],
        tenantId: tenant,
        forceCustomEntityStorage: true,
        filters: { tag: 'keep' },
        page: { page: 1, pageSize: 10 },
      })

      expect(result.total).toBe(5)
      expect(result.items).toEqual([
        { id: 'a-1', cf_code: 123 },
        { id: 'a-2', cf_code: 456 },
        { id: 'b-1', cf_code: '123' },
        { id: 'b-2', cf_code: '456' },
        { id: 'foreign', cf_code: foreignCiphertext },
      ])
      expect(getDek).toHaveBeenCalledTimes(1)
      expect(resolveKindsSpy).toHaveBeenCalledTimes(2)
    } finally {
      factorySpy.mockRestore()
    }
  })

  test('recovers from mid-scan key rotation via eviction and single fresh retry without failing closed (#13739)', async () => {
    const oldKey = Buffer.alloc(32, 31).toString('base64')
    const newKey = Buffer.alloc(32, 32).toString('base64')
    const oldDek = { tenantId: tenant, key: oldKey, fetchedAt: 0 }
    const newDek = { tenantId: tenant, key: newKey, fetchedAt: 1 }
    const sealWith = (dek: typeof oldDek) => {
      const svc = withRequireWriteDek({
        isEnabled: () => true,
        getReadDeks: async () => [dek],
        getCurrentReadDek: async () => dek,
        getWriteDek: async () => dek,
      }) as unknown as TenantDataEncryptionService
      return (value: unknown) => encryptCustomFieldValue(value, tenant, svc, new Map())
    }
    const sealOld = sealWith(oldDek)
    const sealNew = sealWith(newDek)

    const rows: Array<Record<string, unknown>> = []
    for (let index = 1; index <= 8; index += 1) {
      rows.push(row(`old-${index}`, { code: await sealOld(`code-${String(index).padStart(2, '0')}`) }))
    }
    rows.push(
      row('new-9', { code: await sealNew('code-09') }),
      row('new-10', { code: await sealNew('code-10') }),
      row('old-11', { code: await sealOld('code-11') }),
    )

    let rotated = false
    const getCurrentReadDek = jest.fn(async () => {
      if (!rotated) {
        rotated = true
        return oldDek
      }
      return newDek
    })
    const getReadDeks = jest.fn(async () => (rotated ? [newDek, oldDek] : [oldDek]))
    const service = withRequireWriteDek({
      isEnabled: () => true,
      getCurrentReadDek,
      getReadDeks,
      getWriteDek: async () => newDek,
    }) as unknown as TenantDataEncryptionService
    const db = createFakeKysely({
      baseTable: 'custom_entities_storage', hasIndexAny: false, baseCount: rows.length, indexCount: 0,
      customFieldKeys: { [entity]: ['code'] },
      customFieldDefs: [definition('code')],
      rows: { custom_entities_storage: rows },
    })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as never, undefined, undefined, () => service)

    const result = await engine.query(entity, {
      fields: ['id', 'code'],
      tenantId: tenant,
      forceCustomEntityStorage: true,
      sort: [{ field: 'code', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 20 },
    })

    expect(result.total).toBe(11)
    expect(result.items.map((item) => item.code)).toEqual([
      'code-01', 'code-02', 'code-03', 'code-04', 'code-05', 'code-06',
      'code-07', 'code-08', 'code-09', 'code-10', 'code-11',
    ])
    // 1 lookup for oldDek, 1 eviction-retry lookup for newDek; new-10 and old-11 reuse the refreshed key.
    expect(getCurrentReadDek).toHaveBeenCalledTimes(2)
  })

  test('recovers from mid-scan key rotation when assertSealedReadAllowed throws on the stale cached key (#13739)', async () => {
    const oldKey = Buffer.alloc(32, 41).toString('base64')
    const newKey = Buffer.alloc(32, 42).toString('base64')
    const oldDek = { tenantId: tenant, key: oldKey, fetchedAt: 0 }
    const newDek = { tenantId: tenant, key: newKey, fetchedAt: 1 }
    const sealWith = (dek: typeof oldDek) => {
      const svc = withRequireWriteDek({
        isEnabled: () => true,
        getReadDeks: async () => [dek],
        getCurrentReadDek: async () => dek,
        getWriteDek: async () => dek,
      }) as unknown as TenantDataEncryptionService
      return (value: unknown) => encryptCustomFieldValue(value, tenant, svc, new Map())
    }
    const rows = [
      row('doc-1', { code: await sealWith(oldDek)('alpha') }),
      row('doc-2', { code: await sealWith(newDek)('beta') }),
    ]

    let lookupCount = 0
    const getCurrentReadDek = jest.fn(async () => {
      lookupCount += 1
      return lookupCount === 1 ? oldDek : newDek
    })
    const getReadDeks = jest.fn(async () => [newDek, oldDek])
    const service = withRequireWriteDek({
      isEnabled: () => true,
      getCurrentReadDek,
      getReadDeks,
      getWriteDek: async () => newDek,
      assertSealedReadAllowed: () => {
        throw new EncryptionUnavailableError()
      },
    }) as unknown as TenantDataEncryptionService
    const db = createFakeKysely({
      baseTable: 'custom_entities_storage', hasIndexAny: false, baseCount: rows.length, indexCount: 0,
      customFieldKeys: { [entity]: ['code'] },
      customFieldDefs: [definition('code')],
      rows: { custom_entities_storage: rows },
    })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as never, undefined, undefined, () => service)

    const result = await engine.query(entity, {
      fields: ['id', 'code'],
      tenantId: tenant,
      forceCustomEntityStorage: true,
      sort: [{ field: 'code', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })

    expect(result.items).toEqual([
      { id: 'doc-1', code: 'alpha' },
      { id: 'doc-2', code: 'beta' },
    ])
    expect(getCurrentReadDek).toHaveBeenCalledTimes(2)
  })

  test('does not pin a null or kept-sealed unavailable DEK lookup across subsequent rows (#13739)', async () => {
    const { seal } = fixture([])
    const sealedMatch = await seal('recovered')
    const makeEngine = (getCurrentReadDek: jest.Mock) => {
      // `order` is a protected integer key with plaintext numbers so `scanPlaintext` runs
      // while `code` is the only string field invoking DEK lookup and exercises null/unavailable recovery.
      const rows = [
        row('doc-1', { order: 1, code: sealedMatch }),
        row('doc-2', { order: 2, code: sealedMatch }),
        row('doc-3', { order: 3, code: sealedMatch }),
      ]
      const service = withRequireWriteDek({
        isEnabled: () => true,
        getCurrentReadDek,
        getReadDeks: async () => {
          const dek = await getCurrentReadDek()
          return dek ? [dek] : []
        },
        getWriteDek: async () => ({ tenantId: tenant, key: fixedKey, fetchedAt: 0 }),
      }) as unknown as TenantDataEncryptionService
      const db = createFakeKysely({
        baseTable: 'custom_entities_storage', hasIndexAny: false, baseCount: rows.length, indexCount: 0,
        customFieldKeys: { [entity]: ['order', 'code'] },
        customFieldDefs: [definition('order', 'integer'), definition('code')],
        rows: { custom_entities_storage: rows },
      })
      return new HybridQueryEngine(buildEm(db), { query: jest.fn() } as never, undefined, undefined, () => service)
    }

    const nullThenRecovered = jest.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ tenantId: tenant, key: fixedKey, fetchedAt: 0 })
    const nullResult = await makeEngine(nullThenRecovered).query(entity, {
      fields: ['id', 'code'],
      tenantId: tenant,
      forceCustomEntityStorage: true,
      sort: [{ field: 'order', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })
    expect(nullResult.total).toBe(3)
    expect(nullResult.items).toEqual([
      { id: 'doc-1', code: sealedMatch },
      { id: 'doc-2', code: 'recovered' },
      { id: 'doc-3', code: 'recovered' },
    ])
    expect(nullThenRecovered).toHaveBeenCalledTimes(2)

    const throwThenRecovered = jest.fn()
      .mockRejectedValueOnce(new EncryptionUnavailableError())
      .mockResolvedValue({ tenantId: tenant, key: fixedKey, fetchedAt: 0 })
    const keptResult = await runWithSealedReadsKept(
      () => makeEngine(throwThenRecovered).query(entity, {
        fields: ['id', 'code'],
        tenantId: tenant,
        forceCustomEntityStorage: true,
        sort: [{ field: 'order', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 10 },
      }),
      { driverOutage: true },
    )
    expect(keptResult.total).toBe(3)
    expect(keptResult.items).toEqual([
      { id: 'doc-1', code: sealedMatch },
      { id: 'doc-2', code: 'recovered' },
      { id: 'doc-3', code: 'recovered' },
    ])
    expect(throwThenRecovered).toHaveBeenCalledTimes(2)
  })

  test('selectSortedPage matches sortRowsInMemory across top-k and full-sort page boundaries for asc, desc, ties, nulls, and empty sort (#13739)', async () => {
    const rawValues: Array<{ id: string; rank: number | null | undefined; tag: string }> = [
      { id: 'r-01', rank: 50, tag: 'all' },
      { id: 'r-02', rank: 10, tag: 'all' },
      { id: 'r-03', rank: null, tag: 'all' },
      { id: 'r-04', rank: 30, tag: 'all' },
      { id: 'r-05', rank: 10, tag: 'all' },
      { id: 'r-06', rank: 40, tag: 'all' },
      { id: 'r-07', rank: undefined, tag: 'all' },
      { id: 'r-08', rank: 20, tag: 'all' },
      { id: 'r-09', rank: 30, tag: 'all' },
      { id: 'r-10', rank: 5, tag: 'all' },
      { id: 'r-11', rank: 50, tag: 'all' },
      { id: 'r-12', rank: 15, tag: 'all' },
      { id: 'r-13', rank: 25, tag: 'all' },
      { id: 'r-14', rank: 35, tag: 'all' },
      { id: 'r-15', rank: 10, tag: 'all' },
      { id: 'r-16', rank: 45, tag: 'all' },
      { id: 'r-17', rank: null, tag: 'all' },
      { id: 'r-18', rank: 20, tag: 'all' },
      { id: 'r-19', rank: 1, tag: 'all' },
      { id: 'r-20', rank: 60, tag: 'all' },
    ]
    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows, [definition('rank', 'integer'), definition('tag', 'text')])
    for (const entry of rawValues) {
      const doc: Record<string, unknown> = { tag: await seal(entry.tag) }
      if (entry.rank !== undefined) doc.rank = entry.rank === null ? null : await seal(entry.rank)
      rows.push(row(entry.id, doc))
    }

    const expectedPlainRows = rawValues.map((entry) => {
      const plain: Record<string, unknown> = { id: entry.id }
      if (entry.rank !== undefined) plain.rank = entry.rank
      return plain
    })

    for (const sort of [
      [{ field: 'rank', dir: SortDir.Asc }],
      [{ field: 'rank', dir: SortDir.Desc }],
      [],
    ]) {
      const expected = sortRowsInMemory(expectedPlainRows, sort)
      const collected: Array<Record<string, unknown>> = []
      const pageSize = 2
      for (let page = 1; page <= 10; page += 1) {
        const res = await engine.query<Record<string, unknown>>(entity, {
          fields: ['id', 'rank'],
          tenantId: tenant,
          forceCustomEntityStorage: true,
          filters: { tag: 'all' },
          sort,
          page: { page, pageSize },
        })
        expect(res.total).toBe(20)
        expect(res.items).toHaveLength(pageSize)
        collected.push(...res.items)
      }
      expect(collected).toEqual(expected)

      const beyondLast = await engine.query<Record<string, unknown>>(entity, {
        fields: ['id', 'rank'],
        tenantId: tenant,
        forceCustomEntityStorage: true,
        filters: { tag: 'all' },
        sort,
        page: { page: 11, pageSize },
      })
      expect(beyondLast.total).toBe(20)
      expect(beyondLast.items).toEqual([])
    }
  })

  test('fail-closed regression: sealed late candidate and unavailable key on retry still reject before returning any page (#13739)', async () => {
    const wrongKey = Buffer.alloc(32, 99).toString('base64')
    const wrongDek = { tenantId: tenant, key: wrongKey, fetchedAt: 0 }
    const wrongService = withRequireWriteDek({
      isEnabled: () => true,
      getReadDeks: async () => [wrongDek],
      getCurrentReadDek: async () => wrongDek,
      getWriteDek: async () => wrongDek,
    }) as unknown as TenantDataEncryptionService
    const sealWrong = (value: unknown) => encryptCustomFieldValue(value, tenant, wrongService, new Map())

    const rows: Array<Record<string, unknown>> = []
    const { engine, seal } = fixture(rows, [definition('rank', 'integer')])
    for (let index = 1; index <= 19; index += 1) {
      rows.push(row(`ok-${index}`, { rank: await seal(index) }))
    }
    rows.push(row('sealed-20', { rank: await sealWrong(999) }))

    await expect(engine.query(entity, {
      fields: ['id', 'rank'],
      tenantId: tenant,
      forceCustomEntityStorage: true,
      sort: [{ field: 'rank', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 2 },
    })).rejects.toThrow('Cannot compare custom entity ciphertext')

    const retryOutageDek = jest.fn()
      .mockResolvedValueOnce({ tenantId: tenant, key: fixedKey, fetchedAt: 0 })
      .mockRejectedValue(new EncryptionUnavailableError())
    const outageService = withRequireWriteDek({
      isEnabled: () => true,
      getCurrentReadDek: retryOutageDek,
      getReadDeks: async () => [{ tenantId: tenant, key: fixedKey, fetchedAt: 0 }],
      getWriteDek: async () => ({ tenantId: tenant, key: fixedKey, fetchedAt: 0 }),
    }) as unknown as TenantDataEncryptionService
    const outageRows = [
      row('ok-1', { rank: await seal(1) }),
      row('sealed-2', { rank: await sealWrong(2) }),
    ]
    const outageDb = createFakeKysely({
      baseTable: 'custom_entities_storage', hasIndexAny: false, baseCount: outageRows.length, indexCount: 0,
      customFieldKeys: { [entity]: ['rank'] },
      customFieldDefs: [definition('rank', 'integer')],
      rows: { custom_entities_storage: outageRows },
    })
    const outageEngine = new HybridQueryEngine(buildEm(outageDb), { query: jest.fn() } as never, undefined, undefined, () => outageService)

    await expect(outageEngine.query(entity, {
      fields: ['id', 'rank'],
      tenantId: tenant,
      forceCustomEntityStorage: true,
      sort: [{ field: 'rank', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 2 },
    })).rejects.toThrow(EncryptionUnavailableError)
  })
})

describe('HybridQueryEngine process-wide metadata caches (#2967)', () => {
  const originalCfTtl = process.env.QUERY_INDEX_CF_KEYS_CACHE_MS

  afterEach(() => {
    if (originalCfTtl === undefined) delete process.env.QUERY_INDEX_CF_KEYS_CACHE_MS
    else process.env.QUERY_INDEX_CF_KEYS_CACHE_MS = originalCfTtl
  })

  function chainCount(db: any, table: string): number {
    return (db._chains as ChainLog[]).filter((chain) => chain.table === table).length
  }

  function newEngine(db: any, cache?: CacheStrategy): any {
    return new HybridQueryEngine(
      buildEm(db),
      { query: jest.fn() } as any,
      undefined,
      undefined,
      undefined,
      cache ? () => cache : undefined,
    )
  }

  test('reads a table column map once and answers every column lookup from it, across engine instances', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0 })

    expect(await newEngine(db).columnExists('todos', 'tenant_id')).toBe(true)
    const second = newEngine(db)
    expect(await second.columnExists('todos', 'organization_id')).toBe(true)
    expect(await second.columnExists('todos', 'deleted_at')).toBe(true)
    expect((await second.getBaseColumnsForEntity('example:todo')).has('id')).toBe(true)

    expect(chainCount(db, 'information_schema.columns')).toBe(1)
  })

  test('re-reads the column map before reporting a scoping column absent, so a newly added tenant_id applies at once', async () => {
    const columns = [
      { table_name: 'todos', column_name: 'id' },
      { table_name: 'todos', column_name: 'organization_id' },
    ]
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0, columns })

    expect(await newEngine(db).columnExists('todos', 'tenant_id')).toBe(false)
    expect(chainCount(db, 'information_schema.columns')).toBe(1)

    columns.push({ table_name: 'todos', column_name: 'tenant_id' })
    const afterMigration = newEngine(db)
    expect(await afterMigration.columnExists('todos', 'tenant_id')).toBe(true)
    expect(chainCount(db, 'information_schema.columns')).toBe(2)
    expect(await afterMigration.columnExists('todos', 'tenant_id')).toBe(true)
    expect(chainCount(db, 'information_schema.columns')).toBe(2)
  })

  test('uses the refreshed organization column for the first query after a schema change', async () => {
    const columns = [
      { table_name: 'todos', column_name: 'id' },
      { table_name: 'todos', column_name: 'tenant_id' },
      { table_name: 'todos', column_name: 'deleted_at' },
    ]
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 1, indexCount: 0, columns })
    await newEngine(db).getBaseColumnsForEntity('example:todo')
    columns.push({ table_name: 'todos', column_name: 'organization_id' })

    await newEngine(db).query('example:todo', {
      tenantId: 't1',
      organizationId: 'org1',
      fields: ['id', 'organization_id'],
      sort: [{ field: 'organization_id', dir: 'asc' }],
    })

    const orders = (db._chains as ChainLog[]).flatMap((chain) => chain.orderBys)
    expect(orders).toContainEqual(['b.organization_id', 'asc'])
  })

  test('does not cache the empty column map of a table that does not exist yet', async () => {
    const db = createFakeKysely({
      baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0,
      columns: [{ table_name: 'other', column_name: 'id' }],
    })

    expect(await newEngine(db).columnExists('todos', 'id')).toBe(false)
    expect(await newEngine(db).columnExists('todos', 'id')).toBe(false)
    expect(chainCount(db, 'information_schema.columns')).toBe(2)
  })

  test('shares custom field definitions across engine instances through the DI cache', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0 })
    const cache = createMemoryStrategy()

    const first = await newEngine(db, cache).resolveCustomFieldDefs(['example:todo'], 't1')
    const second = await newEngine(db, cache).resolveCustomFieldDefs(['example:todo'], 't1')

    expect(first.map((def: { key: string }) => def.key)).toEqual(['priority'])
    expect(second).toEqual(first)
    expect(chainCount(db, 'custom_field_defs')).toBe(1)
  })

  test.each([
    ['tenant', 't1'],
    ['global', null],
  ])('re-reads definitions after invalidateDefinitionsCache() for a %s definition of the entity', async (_label, definitionTenantId) => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0 })
    const cache = createMemoryStrategy()
    await newEngine(db, cache).resolveCustomFieldDefs(['example:todo'], 't1')

    await invalidateDefinitionsCache(cache, { tenantId: definitionTenantId, organizationId: null, entityIds: ['example:todo'] })
    await newEngine(db, cache).resolveCustomFieldDefs(['example:todo'], 't1')

    expect(chainCount(db, 'custom_field_defs')).toBe(2)
  })

  test('keeps an unrelated entity cached when another entity definitions are invalidated', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0 })
    const cache = createMemoryStrategy()
    await newEngine(db, cache).resolveCustomFieldDefs(['example:todo'], 't1')

    await invalidateDefinitionsCache(cache, { tenantId: 't1', organizationId: null, entityIds: ['customers:customer_entity'] })
    await newEngine(db, cache).resolveCustomFieldDefs(['example:todo'], 't1')

    expect(chainCount(db, 'custom_field_defs')).toBe(1)
  })

  test('bypasses the shared cache for fresh reads', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0 })
    const cache = createMemoryStrategy()
    await newEngine(db, cache).resolveCustomFieldDefs(['example:todo'], 't1')

    await newEngine(db, cache).resolveCustomFieldDefs(['example:todo'], 't1', true)

    expect(chainCount(db, 'custom_field_defs')).toBe(2)
  })

  test('keeps per-instance caching only when no cache is available or the TTL is zero', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0 })
    await newEngine(db).resolveCustomFieldDefs(['example:todo'], 't1')
    await newEngine(db).resolveCustomFieldDefs(['example:todo'], 't1')
    expect(chainCount(db, 'custom_field_defs')).toBe(2)

    process.env.QUERY_INDEX_CF_KEYS_CACHE_MS = '0'
    const cache = createMemoryStrategy()
    const noTtl = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0 })
    await newEngine(noTtl, cache).resolveCustomFieldDefs(['example:todo'], 't1')
    await newEngine(noTtl, cache).resolveCustomFieldDefs(['example:todo'], 't1')
    expect(chainCount(noTtl, 'custom_field_defs')).toBe(2)
    expect(await cache.keys('*')).toEqual([])
  })

  test('falls back to the database when the shared cache fails', async () => {
    const db = createFakeKysely({ baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0 })
    const failing = createMemoryStrategy()
    failing.get = jest.fn().mockRejectedValue(new Error('[internal] cache down'))
    failing.set = jest.fn().mockRejectedValue(new Error('[internal] cache down'))

    const defs = await newEngine(db, failing).resolveCustomFieldDefs(['example:todo'], 't1')

    expect(defs.map((def: { key: string }) => def.key)).toEqual(['priority'])
    expect(chainCount(db, 'custom_field_defs')).toBe(1)
  })

  test('shares resolved custom field sort kinds across engine instances', async () => {
    const db = createFakeKysely({
      baseTable: 'todos', hasIndexAny: false, baseCount: 0, indexCount: 0,
      customFieldKinds: { priority: 'integer' },
    })
    const cache = createMemoryStrategy()

    const first = await newEngine(db, cache).resolveCustomFieldSortKinds(['example:todo'], 't1', ['org1'], ['priority'])
    const second = await newEngine(db, cache).resolveCustomFieldSortKinds(['example:todo'], 't1', ['org1'], ['priority'])

    expect(Array.from(first.entries())).toEqual([['priority', 'integer']])
    expect(Array.from(second.entries())).toEqual([['priority', 'integer']])
    expect(chainCount(db, 'custom_field_defs')).toBe(1)
  })

  test('normalizes custom_field_defs updated_at values and rejects malformed cached updatedAt entries', async () => {
    const dbDate = new Date('2026-03-01T00:00:00.000Z')
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: false,
      baseCount: 0,
      indexCount: 0,
      customFieldDefs: [
        { entity_id: 'example:todo', key: 'as_date', kind: 'text', organization_id: null, tenant_id: 't1', config_json: {}, updated_at: dbDate },
        { entity_id: 'example:todo', key: 'as_string', kind: 'text', organization_id: null, tenant_id: 't1', config_json: {}, updated_at: '2026-03-02T00:00:00.000Z' },
        { entity_id: 'example:todo', key: 'as_number', kind: 'text', organization_id: null, tenant_id: 't1', config_json: {}, updated_at: 1700000000000 },
        { entity_id: 'example:todo', key: 'as_null', kind: 'text', organization_id: null, tenant_id: 't1', config_json: {}, updated_at: null },
        { entity_id: 'example:todo', key: 'as_object', kind: 'text', organization_id: null, tenant_id: 't1', config_json: {}, updated_at: { invalid: true } },
      ],
    })
    const cache = createMemoryStrategy()
    await cache.set('query_index:cf-defs:t1|example:todo', [
      {
        entityId: 'example:todo',
        key: 'stale',
        kind: 'text',
        organizationId: null,
        tenantId: 't1',
        configJson: {},
        updatedAt: { bad: true },
      },
    ])

    const defs = await newEngine(db, cache).resolveCustomFieldDefs(['example:todo'], 't1')

    expect(chainCount(db, 'custom_field_defs')).toBe(1)
    expect(defs.map((def: { key: string; updatedAt: unknown }) => [def.key, def.updatedAt])).toEqual([
      ['as_date', dbDate],
      ['as_string', '2026-03-02T00:00:00.000Z'],
      ['as_number', 1700000000000],
      ['as_null', null],
      ['as_object', null],
    ])
  })
})

describe('HybridQueryEngine search-token schema-mismatch retry guard', () => {
  const originalSearchEnabled = process.env.OM_SEARCH_ENABLED
  const originalInstanceKey = process.env.OM_SEARCH_TOKEN_INSTANCE_KEY

  beforeEach(() => {
    process.env.OM_SEARCH_ENABLED = 'true'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    clearSearchTokenPresenceCache()
    clearSearchTokenDictionaryCache()
    clearBaseTableExistsCache()
    clearBaseColumnsCache()
  })

  afterAll(() => {
    setSearchTokenStorageModeForTests(null)
    if (originalSearchEnabled === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = originalSearchEnabled
    if (originalInstanceKey === undefined) delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
    else process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = originalInstanceKey
  })

  function createSearchMismatchDb(onTodosExecute: (attempt: number) => Promise<Array<Record<string, unknown>>>) {
    let todoExecutions = 0
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 1,
      indexCount: 1,
      rows: {
        search_tokens: [{ one: 1 }],
        search_token_entity_types: [{ id: 1, name: 'example:todo' }],
        search_token_fields: [{ id: 1, name: 'title' }],
      },
      columns: [
        { table_name: 'todos', column_name: 'id', data_type: 'uuid' },
        { table_name: 'todos', column_name: 'title', data_type: 'text' },
        { table_name: 'todos', column_name: 'tenant_id', data_type: 'uuid' },
        { table_name: 'todos', column_name: 'organization_id', data_type: 'uuid' },
        { table_name: 'todos', column_name: 'deleted_at', data_type: 'timestamp' },
      ],
    }) as any

    const originalSelectFrom = db.selectFrom.bind(db)
    db.selectFrom = (rawTable: unknown) => {
      const chain = originalSelectFrom(rawTable)
      const table = typeof rawTable === 'string' ? rawTable.split(/\s+as\s+/i)[0].trim() : ''
      if (table === 'search_tokens') {
        chain.executeTakeFirst = async () => ({ one: 1 })
      }
      if (table === 'todos') {
        const originalExecute = chain.execute.bind(chain)
        chain.execute = async () => {
          const isCountQuery = chain._log.selects.some((sel: unknown) => typeof sel !== 'string')
          if (isCountQuery) return originalExecute()
          todoExecutions += 1
          return onTodosExecute(todoExecutions)
        }
      }
      return chain
    }
    return { db, getTodoExecutions: () => todoExecutions }
  }

  test('passes cachedMode into isSearchTokenSchemaMismatchError and retries when mode changes (42P01 during legacy_v1_with_shadow -> compact_v2)', async () => {
    setSearchTokenStorageModeForTests('legacy_v1_with_shadow')
    const { db, getTodoExecutions } = createSearchMismatchDb(async (attempt) => {
      if (attempt === 1) {
        // Simulate concurrent search-tokens:swap flipping storage mode to compact_v2
        setSearchTokenStorageModeForTests('compact_v2')
        throw Object.assign(new Error('relation "search_tokens_v2" does not exist'), { code: '42P01' })
      }
      return [{ id: '33333333-3333-4333-8333-333333333333', title: 'alpha widget' }]
    })

    const em = { getKysely: () => db } as unknown as EntityManager
    const engine = new HybridQueryEngine(em, new BasicQueryEngine(em))
    const result = await engine.query('example:todo', {
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      fields: ['id', 'title'],
      filters: [{ field: 'title', op: 'ilike', value: '%alpha%' }],
    })

    expect(getTodoExecutions()).toBe(2)
    expect(result.items).toHaveLength(1)
  })

  test('does not retry when re-detected storage mode equals cachedMode (unrelated 22P02 error)', async () => {
    setSearchTokenStorageModeForTests('compact_v2')
    const { db, getTodoExecutions } = createSearchMismatchDb(async () => {
      throw Object.assign(new Error('invalid input syntax for type uuid: "bad"'), { code: '22P02' })
    })

    const em = { getKysely: () => db } as unknown as EntityManager
    const engine = new HybridQueryEngine(em, new BasicQueryEngine(em))
    await expect(engine.query('example:todo', {
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      fields: ['id', 'title'],
      filters: [{ field: 'title', op: 'ilike', value: '%alpha%' }],
    })).rejects.toThrow(/invalid input syntax/)

    expect(getTodoExecutions()).toBe(1)
  })

  test('M6a: invalidates all search-token schema caches before rethrowing schema mismatch in an active transaction', async () => {
    setSearchTokenStorageModeForTests('legacy_v1_with_shadow')
    const { db, getTodoExecutions } = createSearchMismatchDb(async () => {
      throw Object.assign(new Error('relation "search_tokens_v2" does not exist'), { code: '42P01' })
    })
    db.isTransaction = true

    const storageModeModule = await import('@open-mercato/shared/lib/search/storageMode')
    const invalidateSpy = jest.spyOn(storageModeModule, 'invalidateAllSearchTokenSchemaCaches')
    try {
      const em = { getKysely: () => db } as unknown as EntityManager
      const engine = new HybridQueryEngine(em, new BasicQueryEngine(em))
      await expect(engine.query('example:todo', {
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        fields: ['id', 'title'],
        filters: [{ field: 'title', op: 'ilike', value: '%alpha%' }],
      })).rejects.toThrow(/search_tokens_v2/)

      expect(getTodoExecutions()).toBe(1)
      expect(invalidateSpy).toHaveBeenCalledTimes(1)
    } finally {
      invalidateSpy.mockRestore()
    }
  })

  test('M3: plaintext custom-field policy bypass still falls back to ILIKE when useIlikeForNonEncryptedFields is true', () => {
    const engine = new HybridQueryEngine({} as any, { query: jest.fn() } as any)
    const tokensSpy = jest.spyOn(engine as any, 'buildSearchTokensPredicate').mockReturnValue({ __sub: true } as any)
    const wheres: any[] = []
    const q: any = {
      where: (...args: any[]) => {
        wheres.push(args)
        return q
      },
    }
    const baseConfig = {
      enabled: true,
      minTokenLength: 3,
      enablePartials: true,
      hashAlgorithm: 'sha256' as const,
      storeRawTokens: false,
      blocklistedFields: [],
      useIlikeForNonEncryptedFields: true,
    }
    registerSearchModuleConfigs([{
      entities: [{
        entityId: 'example:policy_cf',
        fieldPolicy: { enumFields: ['cf:status_code'] },
      }],
    }])
    try {
      const searchRuntime = {
        enabled: true,
        config: baseConfig,
        fieldPolicy: resolveEntitySearchFieldPolicy('example:policy_cf', baseConfig),
        tenantId: 't1',
        organizationScope: null,
        mintAlias: () => 'st_0',
        encryptedCustomFieldKeys: new Set<string>(),
      }
      ;(engine as any).applyCfFilterFromAlias(q, 'ce', 'example:policy_cf', 'cf:status_code', 'ilike', '%open%', searchRuntime)
      expect(tokensSpy).not.toHaveBeenCalled()
      expect(wheres).toHaveLength(1)
      expect(JSON.stringify(wheres[0][0].toOperationNode())).toContain('ilike')
    } finally {
      registerSearchModuleConfigs([])
    }
  })

  test('M4: queryCustomEntity populates searchRuntime.multilineCustomFieldKeys for cf: ilike token queries', async () => {
    const prevPartials = process.env.OM_SEARCH_ENABLE_PARTIAL
    const prevLongText = process.env.OM_SEARCH_LONG_TEXT_PARTIALS
    process.env.OM_SEARCH_ENABLE_PARTIAL = 'true'
    process.env.OM_SEARCH_LONG_TEXT_PARTIALS = 'false'
    setSearchTokenStorageModeForTests('legacy_v1')
    try {
      const db = createFakeKysely({
        baseTable: 'custom_entities_storage',
        hasIndexAny: false,
        baseCount: 0,
        indexCount: 0,
        customFieldDefs: [
          {
            entity_id: 'custom:note',
            key: 'body',
            kind: 'multiline',
            config_json: {},
            organization_id: null,
            tenant_id: '11111111-1111-4111-8111-111111111111',
            is_active: true,
            deleted_at: null,
            updated_at: null,
          },
        ],
        rows: {
          custom_entities: [{ id: 'reg-1' }],
          custom_entities_storage: [],
          search_tokens: [{ one: 1 }],
        },
      }) as any
      const originalSelectFrom = db.selectFrom.bind(db)
      db.selectFrom = (rawTable: unknown) => {
        const chain = originalSelectFrom(rawTable)
        const table = typeof rawTable === 'string' ? rawTable.split(/\s+as\s+/i)[0].trim() : ''
        if (table === 'search_tokens') {
          chain.executeTakeFirst = async () => ({ one: 1 })
        }
        return chain
      }
      const em = { getKysely: () => db } as unknown as EntityManager
      const engine = new HybridQueryEngine(em, new BasicQueryEngine(em))
      const spy = jest.spyOn(engine as any, 'applyCfFilterFromAlias')

      await engine.query('custom:note', {
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        fields: ['id', 'cf:body'],
        filters: [{ field: 'cf:body', op: 'ilike', value: '%longword%' }],
      })

      expect(spy).toHaveBeenCalled()
      const passedSearchRuntime = spy.mock.calls[0]?.[6] as { multilineCustomFieldKeys?: Set<string> } | undefined
      expect(passedSearchRuntime?.multilineCustomFieldKeys).toEqual(new Set(['body']))
    } finally {
      if (prevPartials === undefined) delete process.env.OM_SEARCH_ENABLE_PARTIAL
      else process.env.OM_SEARCH_ENABLE_PARTIAL = prevPartials
      if (prevLongText === undefined) delete process.env.OM_SEARCH_LONG_TEXT_PARTIALS
      else process.env.OM_SEARCH_LONG_TEXT_PARTIALS = prevLongText
    }
  })

  test('Major-5: resolveCustomFieldDefs filters deleted_at IS NULL and resolveCustomFieldSearchMeta scopes encrypted/multiline keys to orgScope', async () => {
    const prevEnc = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    try {
      const db = createFakeKysely({
        baseTable: 'todos',
        hasIndexAny: false,
        baseCount: 0,
        indexCount: 0,
      }) as any
      const engine = new HybridQueryEngine({ getKysely: () => db } as unknown as EntityManager, new BasicQueryEngine({ getKysely: () => db } as unknown as EntityManager))

      await (engine as any).resolveCustomFieldDefs(['example:todo'], 't1')
      const cfDefsChain = db._chains.find((c: ChainLog) => c.table === 'custom_field_defs')
      expect(cfDefsChain).toBeDefined()
      expect(cfDefsChain!.wheres).toContainEqual(['deleted_at', 'is', null])

      ;(engine as any).resolveCustomFieldDefs = jest.fn().mockResolvedValue([
        {
          entityId: 'example:todo',
          key: 'tier',
          kind: 'text',
          organizationId: 'org-a',
          tenantId: 't1',
          configJson: { encrypted: false },
          updatedAt: null,
        },
        {
          entityId: 'example:todo',
          key: 'tier',
          kind: 'multiline',
          organizationId: 'org-b',
          tenantId: 't1',
          configJson: { encrypted: true },
          updatedAt: null,
        },
      ])

      expect(
        await (engine as any).resolveCustomFieldSearchMeta(['example:todo'], 't1', { ids: ['org-a'], includeNull: false }),
      ).toEqual({
        encryptedKeys: new Set(),
        multilineKeys: new Set(),
      })

      expect(
        await (engine as any).resolveCustomFieldSearchMeta(['example:todo'], 't1', { ids: ['org-b'], includeNull: false }),
      ).toEqual({
        encryptedKeys: new Set(['tier']),
        multilineKeys: new Set(['tier']),
      })

      expect(
        await (engine as any).resolveCustomFieldSearchMeta(['example:todo'], 't1', null),
      ).toEqual({
        encryptedKeys: new Set(['tier']),
        multilineKeys: new Set(['tier']),
      })
    } finally {
      if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = prevEnc
    }
  })

  test('omits organization scope on joined table and search_tokens when join.organizationScoped is false', async () => {
    const prevSearchEnabled = process.env.OM_SEARCH_ENABLED
    process.env.OM_SEARCH_ENABLED = 'true'
    try {
      const db = createFakeKysely({
        baseTable: 'todos',
        hasIndexAny: true,
        baseCount: 1,
        indexCount: 1,
        columns: [
          { table_name: 'todos', column_name: 'id', data_type: 'uuid' },
          { table_name: 'todos', column_name: 'tenant_id', data_type: 'uuid' },
          { table_name: 'todos', column_name: 'organization_id', data_type: 'uuid' },
          { table_name: 'todos', column_name: 'price_kind_id', data_type: 'uuid' },
          { table_name: 'todos', column_name: 'product_id', data_type: 'uuid' },
          { table_name: 'todos', column_name: 'deleted_at', data_type: 'timestamptz' },
          { table_name: 'catalog_price_kinds', column_name: 'id', data_type: 'uuid' },
          { table_name: 'catalog_price_kinds', column_name: 'tenant_id', data_type: 'uuid' },
          { table_name: 'catalog_price_kinds', column_name: 'organization_id', data_type: 'uuid' },
          { table_name: 'catalog_price_kinds', column_name: 'title', data_type: 'text' },
          { table_name: 'catalog_price_kinds', column_name: 'deleted_at', data_type: 'timestamptz' },
          { table_name: 'catalog_products', column_name: 'id', data_type: 'uuid' },
          { table_name: 'catalog_products', column_name: 'tenant_id', data_type: 'uuid' },
          { table_name: 'catalog_products', column_name: 'organization_id', data_type: 'uuid' },
          { table_name: 'catalog_products', column_name: 'title', data_type: 'text' },
          { table_name: 'catalog_products', column_name: 'deleted_at', data_type: 'timestamptz' },
        ],
      })
      const em = buildEm(db)
      const fallback = new BasicQueryEngine(em)
      const fallbackQuery = jest.spyOn(fallback, 'query')
      const engine = new HybridQueryEngine(em, fallback)
      const availability = (engine as any).searchAvailability()
      jest.spyOn(availability, 'staticEnabled').mockResolvedValue(true)
      const hasTokensSpy = jest.spyOn(availability, 'hasTokens').mockResolvedValue(true)
      const applyTokensSpy = jest.spyOn(engine as any, 'applySearchTokens')
      const applyOrgScopeSpy = jest.spyOn(engine as any, 'applyOrganizationScope')

      await engine.query('example:todo', {
        tenantId: 't1',
        organizationId: 'org-b',
        fields: ['id'],
        joins: [
          {
            alias: 'price_kind',
            table: 'catalog_price_kinds',
            entityId: 'catalog:catalog_price_kind',
            from: { field: 'price_kind_id' },
            to: { field: 'id' },
            organizationScoped: false,
          },
          {
            alias: 'price_product',
            table: 'catalog_products',
            entityId: 'catalog:catalog_product',
            from: { field: 'product_id' },
            to: { field: 'id' },
          },
        ],
        filters: {
          $or: [
            { 'price_kind.title': { $ilike: '%wholesale%' } },
            { 'price_product.title': { $ilike: '%wholesale%' } },
          ],
        },
      })

      expect(fallbackQuery).not.toHaveBeenCalled()

      const priceKindChain = db._chains.find((c) => c.table === 'catalog_price_kinds')
      expect(priceKindChain).toBeDefined()
      expect(priceKindChain!.wheres).toContainEqual(['price_kind.tenant_id', '=', 't1'])

      const productChain = db._chains.find((c) => c.table === 'catalog_products')
      expect(productChain).toBeDefined()
      expect(productChain!.wheres).toContainEqual(['price_product.tenant_id', '=', 't1'])

      const scopedColumns = applyOrgScopeSpy.mock.calls.map((call) => call[1])
      expect(scopedColumns).not.toContain('price_kind.organization_id')
      expect(scopedColumns).toContain('price_product.organization_id')

      expect(hasTokensSpy).toHaveBeenCalledWith('catalog:catalog_price_kind', 't1', null)
      expect(hasTokensSpy).toHaveBeenCalledWith('catalog:catalog_product', 't1', { ids: ['org-b'], includeNull: false })
      expect(applyTokensSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          entity: 'catalog:catalog_price_kind',
          field: 'title',
          tenantId: 't1',
          organizationScope: null,
        }),
      )
      expect(applyTokensSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          entity: 'catalog:catalog_product',
          field: 'title',
          tenantId: 't1',
          organizationScope: { ids: ['org-b'], includeNull: false },
        }),
      )
    } finally {
      if (prevSearchEnabled === undefined) delete process.env.OM_SEARCH_ENABLED
      else process.env.OM_SEARCH_ENABLED = prevSearchEnabled
    }
  })
})

describe('HybridQueryEngine deferred LEFT JOIN entity_indexes (#14404)', () => {
  const TENANT = '00000000-0000-4000-8000-000000000001'
  const ORG = '00000000-0000-4000-8000-000000000002'

  function createSqlCaptureHarness(columnsByTable: Record<string, string[]>, customFieldKeys: string[] = ['priority']) {
    const capture = createCaptureDb({
      columns: columnsByTable,
      rows: (query) => {
        if (query.sql.includes('from "entity_indexes"') && query.sql.includes('limit')) {
          return [{ entity_id: 'row-1' }]
        }
        if (query.sql.includes('from "entity_index_coverage"')) {
          return [{
            base_count: '10',
            indexed_count: '10',
            vector_indexed_count: null,
            refreshed_at: new Date(),
            organization_id: null,
          }]
        }
        if (query.sql.includes('from "custom_field_defs"')) {
          return customFieldKeys.map((key) => ({
            entity_id: 'catalog:catalog_product',
            key,
            is_active: true,
            kind: 'text',
            tenant_id: null,
          }))
        }
        return undefined
      },
    })
    const em = { getKysely: () => capture.db } as unknown as EntityManager
    const fallback = {
      query: jest.fn(async () => {
        throw new Error('[internal] Expected HybridQueryEngine to handle query without fallback')
      }),
    }
    const hybrid = new HybridQueryEngine(em, fallback as unknown as BasicQueryEngine)
    return { capture, hybrid, fallback }
  }

  function findDataQuery(capture: ReturnType<typeof createCaptureDb>, baseTable = 'catalog_products') {
    const dataQueries = capture.queries.filter((q) =>
      q.sql.includes(`"${baseTable}"`) &&
      !q.sql.includes('"information_schema"') &&
      !q.sql.includes('from "entity_index_coverage"') &&
      !/^select count\(\*\)/i.test(q.sql.trim()),
    )
    return dataQueries.at(-1)
  }

  const baseProductCols = [
    'id',
    'tenant_id',
    'organization_id',
    'deleted_at',
    'title',
    'sku',
    'created_at',
  ]

  test('Path A (pruned): omits LEFT JOIN entity_indexes completely on non-CF queries', async () => {
    const { capture, hybrid, fallback } = createSqlCaptureHarness({ catalog_products: baseProductCols })
    await hybrid.query('catalog:catalog_product', {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title'],
      sort: [{ field: 'title', dir: SortDir.Asc }],
      page: { page: 2, pageSize: 20 },
    })

    expect(fallback.query).not.toHaveBeenCalled()
    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "catalog_products" as "b"')
    expect(dataStmt!.sql).not.toContain('entity_indexes')
    expect(dataStmt!.sql).not.toContain('__om_page')
    expect(dataStmt!.sql).toContain('order by "b"."title" asc, "b"."id" asc')
    expect(dataStmt!.sql).toContain('limit $')
    expect(dataStmt!.sql).toContain('offset $')
  })

  test('Path A (pruned): readIds single-id path stays flat with zero entity_indexes join', async () => {
    const { capture, hybrid } = createSqlCaptureHarness({ catalog_products: baseProductCols })
    const readIdsSpy = jest.fn(async (_db: unknown, _builder: unknown, _col: string, run: () => Promise<string[]>) => {
      await run()
      return ['id-1']
    })

    const result = await queryExportContinuation(
      hybrid,
      'catalog:catalog_product',
      {
        tenantId: TENANT,
        organizationId: ORG,
        fields: ['id'],
        decryptEncryptedFields: false,
        page: { page: 1, pageSize: 25 },
      },
      { allowPageOne: true, readIds: readIdsSpy },
    )

    expect(readIdsSpy).toHaveBeenCalledTimes(1)
    expect(result.items).toEqual([{ id: 'id-1' }])
    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "catalog_products" as "b"')
    expect(dataStmt!.sql).not.toContain('entity_indexes')
    expect(dataStmt!.sql).not.toContain('__om_page')
  })

  test('Path A (pruned): org-less tables with no cf:* selection omit LEFT JOIN entity_indexes', async () => {
    const { capture, hybrid } = createSqlCaptureHarness({
      roles: ['id', 'tenant_id', 'deleted_at', 'name'],
    })
    await hybrid.query('auth:role', {
      tenantId: TENANT,
      fields: ['id', 'name'],
      sort: [{ field: 'name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 20 },
    })

    const dataStmt = findDataQuery(capture, 'roles')
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "roles" as "b"')
    expect(dataStmt!.sql).not.toContain('entity_indexes')
    expect(dataStmt!.sql).not.toContain('__om_page')
  })

  test('Path B1 (deferred): builds inner LIMIT page, middle row_number() OVER (), and outer LEFT JOIN entity_indexes + inlineCount', async () => {
    const { capture, hybrid, fallback } = createSqlCaptureHarness({ catalog_products: baseProductCols })
    await hybrid.query('catalog:catalog_product', {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title', 'cf:priority'],
      includeCustomFields: ['priority'],
      inlineListCount: true,
      sort: [{ field: 'title', dir: SortDir.Asc }],
      page: { page: 2, pageSize: 15 },
    })

    expect(fallback.query).not.toHaveBeenCalled()
    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    const sqlText = dataStmt!.sql

    // Outer shape: selects requested columns + inline count from numbered subquery aliased as "b"
    expect(sqlText).toContain('as "cf_priority"')
    expect(sqlText).toContain('as "__om_list_count"')
    expect(sqlText).toContain('select "__om_page".*, row_number() over () as "__om_page_ord" from (select ')
    expect(sqlText).toContain(') as "__om_page") as "b" left join "entity_indexes" as "ei"')
    expect(sqlText).toContain('order by "b"."__om_page_ord" asc')

    // Inner __om_page must carry ORDER BY + LIMIT + OFFSET and NEVER join entity_indexes or inlineCount
    const innerMatch = sqlText.match(/row_number\(\) over \(\) as "__om_page_ord" from \((.+?)\) as "__om_page"/)
    expect(innerMatch).not.toBeNull()
    const innerBody = innerMatch![1]
    expect(innerBody).not.toContain('entity_indexes')
    expect(innerBody).not.toContain('__om_list_count')
    expect(innerBody).toContain('order by "b"."title" asc, "b"."id" asc')
    expect(innerBody).toContain('limit $')
    expect(innerBody).toContain('offset $')

    // Outer SELECT must NOT project __om_page_ord
    const outerSelectClause = sqlText.slice(0, sqlText.indexOf(' from (select "__om_page".*'))
    expect(outerSelectClause).not.toContain('__om_page_ord')
    expect(outerSelectClause).toContain('as "__om_list_count"')
  })

  test.each([
    { label: 'cf-only narrow fields', fields: ['cf:priority'], forbiddenOuter: ['"b"."id" as "id"', '"b"."organization_id" as "organization_id"', '"b"."tenant_id" as "tenant_id"'] },
    { label: 'base + cf narrow fields without id', fields: ['title', 'cf:priority'], forbiddenOuter: ['"b"."id" as "id"', '"b"."organization_id" as "organization_id"', '"b"."tenant_id" as "tenant_id"'] },
  ])('Path B1 (deferred): $label injects join keys into inner SELECT only, never outer SELECT', async ({ fields, forbiddenOuter }) => {
    const { capture, hybrid } = createSqlCaptureHarness({ catalog_products: baseProductCols })
    await hybrid.query('catalog:catalog_product', {
      tenantId: TENANT,
      organizationId: ORG,
      fields,
      includeCustomFields: ['priority'],
      sort: [{ field: 'title', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })

    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    const sqlText = dataStmt!.sql
    const outerSelect = sqlText.slice(0, sqlText.indexOf(' from (select "__om_page".*'))
    const innerMatch = sqlText.match(/from \(select (.+?) from "catalog_products" as "b"/)
    expect(innerMatch).not.toBeNull()
    const innerSelect = innerMatch![1]

    // Inner SELECT always includes join keys
    expect(innerSelect).toContain('"b"."id" as "id"')
    expect(innerSelect).toContain('"b"."organization_id" as "organization_id"')
    expect(innerSelect).toContain('"b"."tenant_id" as "tenant_id"')

    // Outer SELECT projects strictly selectFields and never leaks join keys or __om_page_ord
    expect(outerSelect).toContain('as "cf_priority"')
    expect(outerSelect).not.toContain('__om_page_ord')
    for (const forbidden of forbiddenOuter) {
      expect(outerSelect).not.toContain(forbidden)
    }
  })

  test('Legacy fallback: cf:* sort falls back to legacy applyQueryShape', async () => {
    const { capture, hybrid } = createSqlCaptureHarness({ catalog_products: baseProductCols })
    await hybrid.query('catalog:catalog_product', {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title', 'cf:priority'],
      includeCustomFields: ['priority'],
      sort: [{ field: 'cf:priority', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })

    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "catalog_products" as "b" left join "entity_indexes" as "ei"')
    expect(dataStmt!.sql).not.toContain('__om_page')
  })

  test('Legacy fallback: cf:* filter falls back to legacy applyQueryShape', async () => {
    const { capture, hybrid } = createSqlCaptureHarness({ catalog_products: baseProductCols })
    await hybrid.query('catalog:catalog_product', {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title', 'cf:priority'],
      includeCustomFields: ['priority'],
      filters: { 'cf:priority': { $eq: 'high' } },
      page: { page: 1, pageSize: 10 },
    })

    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "catalog_products" as "b" left join "entity_indexes" as "ei"')
    expect(dataStmt!.sql).not.toContain('__om_page')
  })

  test('Legacy fallback: non-base doc filter falls back to legacy applyQueryShape', async () => {
    const { capture, hybrid } = createSqlCaptureHarness({ catalog_products: baseProductCols })
    await hybrid.query('catalog:catalog_product', {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title'],
      filters: { non_base_doc_field: { $eq: 'val' } },
      page: { page: 1, pageSize: 10 },
    })

    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "catalog_products" as "b" left join "entity_indexes" as "ei"')
    expect(dataStmt!.sql).not.toContain('__om_page')
  })

  test('Legacy fallback: $or with cf:* member falls back to legacy applyQueryShape', async () => {
    const { capture, hybrid } = createSqlCaptureHarness({ catalog_products: baseProductCols })
    await hybrid.query('catalog:catalog_product', {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title', 'cf:priority'],
      includeCustomFields: ['priority'],
      filters: {
        $or: [
          { title: { $eq: 'alpha' } },
          { 'cf:priority': { $eq: 'high' } },
        ],
      },
      page: { page: 1, pageSize: 10 },
    })

    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "catalog_products" as "b" left join "entity_indexes" as "ei"')
    expect(dataStmt!.sql).not.toContain('__om_page')
  })

  test('Legacy fallback: preparedCfSources (customFieldSources) stays on legacy applyQueryShape', async () => {
    const { capture, hybrid } = createSqlCaptureHarness({
      catalog_products: baseProductCols,
      product_profiles: ['id', 'product_id', 'tenant_id', 'organization_id'],
    })
    await hybrid.query('catalog:catalog_product', {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title', 'cf:priority'],
      includeCustomFields: ['priority'],
      customFieldSources: [{
        entityId: 'catalog:product_profile',
        table: 'product_profiles',
        alias: 'prod_profile',
        recordIdColumn: 'id',
        join: { fromField: 'id', toField: 'product_id' },
      }],
      page: { page: 1, pageSize: 10 },
    })

    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "catalog_products" as "b" left join "entity_indexes" as "ei"')
    expect(dataStmt!.sql).not.toContain('__om_page')
  })

  test('Legacy fallback: non-base search-token source with ilike filter stays on legacy applyQueryShape', async () => {
    const prevSearchEnabled = process.env.OM_SEARCH_ENABLED
    process.env.OM_SEARCH_ENABLED = 'true'
    try {
      const { capture, hybrid } = createSqlCaptureHarness({
        catalog_products: baseProductCols,
        product_profiles: ['id', 'product_id', 'tenant_id', 'organization_id'],
      })
      const availability = (hybrid as any).searchAvailability()
      jest.spyOn(availability, 'staticEnabled').mockResolvedValue(true)
      jest.spyOn(availability, 'anySourceHasTokens').mockResolvedValue(true)

      await hybrid.query('catalog:catalog_product', {
        tenantId: TENANT,
        organizationId: ORG,
        fields: ['id', 'title'],
        filters: { title: { $ilike: '%widget%' } },
        customFieldSources: [{
          entityId: 'catalog:product_profile',
          table: 'product_profiles',
          alias: 'prod_profile',
          recordIdColumn: 'id',
          join: { fromField: 'id', toField: 'product_id' },
        }],
        page: { page: 1, pageSize: 10 },
      })

      const dataStmt = findDataQuery(capture)
      expect(dataStmt).toBeDefined()
      expect(dataStmt!.sql).toContain('from "catalog_products" as "b" left join "entity_indexes" as "ei"')
      expect(dataStmt!.sql).not.toContain('__om_page')
    } finally {
      if (prevSearchEnabled === undefined) delete process.env.OM_SEARCH_ENABLED
      else process.env.OM_SEARCH_ENABLED = prevSearchEnabled
    }
  })

  test('Legacy fallback: org-less table projecting cf:* falls back to legacy applyQueryShape', async () => {
    const { capture, hybrid } = createSqlCaptureHarness({
      roles: ['id', 'tenant_id', 'deleted_at', 'name'],
    })
    await hybrid.query('auth:role', {
      tenantId: TENANT,
      fields: ['id', 'name', 'cf:priority'],
      includeCustomFields: ['priority'],
      page: { page: 1, pageSize: 10 },
    })

    const dataStmt = findDataQuery(capture, 'roles')
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "roles" as "b" left join "entity_indexes" as "ei"')
    expect(dataStmt!.sql).not.toContain('__om_page')
  })

  test('Legacy fallback: table with colliding __om_page_ord column projecting cf:* falls back to legacy', async () => {
    const { capture, hybrid } = createSqlCaptureHarness({
      catalog_products: [...baseProductCols, '__om_page_ord'],
    })
    await hybrid.query('catalog:catalog_product', {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['id', 'title', 'cf:priority'],
      includeCustomFields: ['priority'],
      page: { page: 1, pageSize: 10 },
    })

    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "catalog_products" as "b" left join "entity_indexes" as "ei"')
    expect(dataStmt!.sql).not.toContain('__om_page"')
  })

  test('Legacy fallback: table lacking id column projecting cf:* falls back to legacy', async () => {
    const { capture, hybrid } = createSqlCaptureHarness({
      catalog_products: ['tenant_id', 'organization_id', 'deleted_at', 'title'],
    })
    await hybrid.query('catalog:catalog_product', {
      tenantId: TENANT,
      organizationId: ORG,
      fields: ['title', 'cf:priority'],
      includeCustomFields: ['priority'],
      page: { page: 1, pageSize: 10 },
    })

    const dataStmt = findDataQuery(capture)
    expect(dataStmt).toBeDefined()
    expect(dataStmt!.sql).toContain('from "catalog_products" as "b" left join "entity_indexes" as "ei"')
    expect(dataStmt!.sql).not.toContain('__om_page')
  })

  test('emits dataShape telemetry (pruned / deferred / legacy) in debug logs and captureSqlTiming metadata', async () => {
    const prevDebug = process.env.OM_QUERY_INDEX_DEBUG
    const prevSqlDebug = process.env.QUERY_ENGINE_DEBUG_SQL
    process.env.OM_QUERY_INDEX_DEBUG = 'true'
    process.env.QUERY_ENGINE_DEBUG_SQL = 'true'
    try {
      const { hybrid } = createSqlCaptureHarness({ catalog_products: baseProductCols })
      const debugSpy = jest.spyOn(hybrid as any, 'debug')
      const timingSpy = jest.spyOn(hybrid as any, 'captureSqlTiming')

      // 1. pruned
      await hybrid.query('catalog:catalog_product', {
        tenantId: TENANT,
        organizationId: ORG,
        fields: ['id', 'title'],
        page: { page: 1, pageSize: 10 },
      })
      // 2. deferred
      await hybrid.query('catalog:catalog_product', {
        tenantId: TENANT,
        organizationId: ORG,
        fields: ['id', 'title', 'cf:priority'],
        includeCustomFields: ['priority'],
        page: { page: 1, pageSize: 10 },
      })
      // 3. legacy
      await hybrid.query('catalog:catalog_product', {
        tenantId: TENANT,
        organizationId: ORG,
        fields: ['id', 'title', 'cf:priority'],
        includeCustomFields: ['priority'],
        filters: { 'cf:priority': { $eq: 'high' } },
        page: { page: 1, pageSize: 10 },
      })

      const dataDebugShapes = debugSpy.mock.calls
        .filter(([label]) => label === 'query:sql:data')
        .map(([, payload]) => (payload as Record<string, unknown>).dataShape)
      expect(dataDebugShapes).toEqual(['pruned', 'deferred', 'legacy'])

      const dataTimingShapes = timingSpy.mock.calls
        .filter(([label]) => label === 'query:sql:data')
        .map(([, , , meta]) => (meta as Record<string, unknown>).dataShape)
      expect(dataTimingShapes).toEqual(['pruned', 'deferred', 'legacy'])
    } finally {
      if (prevDebug === undefined) delete process.env.OM_QUERY_INDEX_DEBUG
      else process.env.OM_QUERY_INDEX_DEBUG = prevDebug
      if (prevSqlDebug === undefined) delete process.env.QUERY_ENGINE_DEBUG_SQL
      else process.env.QUERY_ENGINE_DEBUG_SQL = prevSqlDebug
    }
  })

  test('includeCustomFields hides keys defined only in another organization', async () => {
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 1,
      indexCount: 1,
      customFieldDefs: [
        { entity_id: 'example:todo', key: 'shared_note', kind: 'text', organization_id: null, tenant_id: 't1' },
        { entity_id: 'example:todo', key: 'org_a_only', kind: 'text', organization_id: 'org-a', tenant_id: 't1' },
        { entity_id: 'example:todo', key: 'org_b_only', kind: 'text', organization_id: 'org-b', tenant_id: 't1' },
      ],
      rows: {
        todos: [{
          id: 'todo-1',
          tenant_id: 't1',
          organization_id: 'org-a',
          cf_shared_note: null,
          cf_org_a_only: null,
          cf_org_b_only: null,
        }],
      },
    })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as any, () => ({ emitEvent: jest.fn() }))
    const result = await engine.query('example:todo', {
      fields: ['id'],
      includeCustomFields: true,
      organizationId: 'org-a',
      tenantId: 't1',
      page: { page: 1, pageSize: 10 },
    })
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toEqual(expect.objectContaining({ id: 'todo-1', cf_org_a_only: null }))
    expect(result.items[0]).not.toHaveProperty('cf_org_b_only')

    const listRows = result.items as Array<Record<string, unknown>>
    const csv = serializeExport({ columns: ensureColumns(listRows), rows: listRows }, 'csv').body
    expect(csv.split('\n')[0]).not.toContain('Org B Only')
  })

  test('custom entity includeCustomFields hides keys defined only in another organization', async () => {
    const db = createFakeKysely({
      baseTable: 'custom_entities_storage',
      hasIndexAny: false,
      baseCount: 1,
      indexCount: 0,
      customFieldDefs: [
        { entity_id: 'example:custom_thing', key: 'org_a_only', kind: 'text', organization_id: 'org-a', tenant_id: 't1' },
        { entity_id: 'example:custom_thing', key: 'org_b_only', kind: 'text', organization_id: 'org-b', tenant_id: 't1' },
      ],
      rows: {
        custom_entities: [{ id: 'reg1' }],
        custom_entities_storage: [{
          id: 'doc-1',
          entity_id: 'doc-1',
          tenant_id: 't1',
          organization_id: 'org-a',
          cf_org_a_only: null,
          cf_org_b_only: null,
        }],
      },
    })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as any, () => ({ emitEvent: jest.fn() }))
    jest.spyOn(engine as any, 'isCustomEntity').mockResolvedValue(true)
    const result = await engine.query('example:custom_thing', {
      fields: ['id'],
      includeCustomFields: true,
      organizationId: 'org-a',
      tenantId: 't1',
      page: { page: 1, pageSize: 10 },
    })
    expect(result.items[0]).toEqual(expect.objectContaining({ cf_org_a_only: null }))
    expect(result.items[0]).not.toHaveProperty('cf_org_b_only')
    const listRows = result.items as Array<Record<string, unknown>>
    expect(serializeExport({ columns: ensureColumns(listRows), rows: listRows }, 'csv').body.split('\n')[0]).not.toContain('Org B Only')
  })

  test('multi-org includeCustomFields drops cf keys the record organization cannot see', async () => {
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 2,
      indexCount: 2,
      customFieldDefs: [
        { entity_id: 'example:todo', key: 'org_a_only', kind: 'text', organization_id: 'org-a', tenant_id: 't1' },
        { entity_id: 'example:todo', key: 'org_b_only', kind: 'text', organization_id: 'org-b', tenant_id: 't1' },
      ],
      rows: {
        todos: [
          { id: 'a', tenant_id: 't1', organization_id: 'org-a', cf_org_a_only: null, cf_org_b_only: null },
          { id: 'b', tenant_id: 't1', organization_id: 'org-b', cf_org_a_only: null, cf_org_b_only: null },
        ],
      },
    })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as any, () => ({ emitEvent: jest.fn() }))
    const result = await engine.query('example:todo', {
      fields: ['id', 'organization_id'],
      includeCustomFields: true,
      organizationIds: ['org-a', 'org-b'],
      tenantId: 't1',
      page: { page: 1, pageSize: 10 },
    })
    const byId = Object.fromEntries((result.items as Array<Record<string, unknown>>).map((item) => [String(item.id), item]))
    expect(byId.a).toHaveProperty('cf_org_a_only')
    expect(byId.a).not.toHaveProperty('cf_org_b_only')
    expect(byId.b).toHaveProperty('cf_org_b_only')
    expect(byId.b).not.toHaveProperty('cf_org_a_only')
  })

  test('explicit empty organizationIds fails closed to shared custom fields and reports stripping errors', async () => {
    const db = createFakeKysely({
      baseTable: 'todos',
      hasIndexAny: true,
      baseCount: 1,
      indexCount: 1,
      customFieldDefs: [
        { entity_id: 'example:todo', key: 'shared_note', kind: 'text', organization_id: null, tenant_id: 't1' },
        { entity_id: 'example:todo', key: 'org_a_only', kind: 'text', organization_id: 'org-a', tenant_id: 't1' },
      ],
      rows: {
        todos: [{
          id: 'todo-1',
          tenant_id: 't1',
          organization_id: null,
          cf_shared_note: null,
          cf_org_a_only: null,
        }],
      },
    })
    const engine = new HybridQueryEngine(buildEm(db), { query: jest.fn() } as any, () => ({ emitEvent: jest.fn() }))
    const resolvedKeys = await (engine as any).resolveAvailableCustomFieldKeys(['example:todo'], 't1', [])
    expect(resolvedKeys).toEqual(['shared_note'])

    const reportError = jest.fn()
    const unregisterTelemetry = registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    try {
      jest.spyOn(engine as any, 'resolveCustomFieldDefs').mockRejectedValueOnce(new Error('defs unavailable'))
      await (engine as any).stripInvisibleCustomFieldKeys(
        [{ id: 'todo-1', organization_id: 'org-a', cf_org_b_only: null }],
        ['example:todo'],
        { includeCustomFields: true, organizationId: 'org-a', tenantId: 't1' },
        'org-a',
      )
      expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'query_index',
        code: 'query_index.custom_field_strip_failed',
        attributes: { entityIds: 'example:todo' },
      })
    } finally {
      unregisterTelemetry()
    }
  })
})
