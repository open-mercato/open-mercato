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
import {
  clearSearchTokenPresenceCache,
  createSearchTokenAvailability,
  hasSearchFilter,
  isSearchFilterOp,
  type OrganizationScope,
  type SearchTokenProbeDb,
  type SearchTokenProbeQueryBuilder,
} from '../availability'
import { clearSearchTokenDictionaryCache } from '../dictionary'
import { setSearchTokenStorageModeForTests } from '../storageMode'

beforeEach(() => {
  clearSearchTokenPresenceCache()
  clearSearchTokenDictionaryCache()
  setSearchTokenStorageModeForTests('compact_v2')
  delete process.env.OM_SEARCH_TOKEN_PRESENCE_CACHE_MS
})

afterAll(() => {
  setSearchTokenStorageModeForTests(null)
  delete process.env.OM_SEARCH_TOKEN_PRESENCE_CACHE_MS
})

type ProbeLog = { table: string; wheres: unknown[][] }

const DEFAULT_DICT_IDS: Record<string, number> = {
  'example:todo': 1,
  'example:other': 2,
  'example:first': 3,
  'example:second': 4,
  'example:third': 5,
}

function createFakeDb(options?: {
  rowsByTable?: Record<string, object | undefined>
  failTables?: string[]
  dictIds?: Record<string, number>
}) {
  const probes: ProbeLog[] = []
  const dictMap = options?.dictIds ?? DEFAULT_DICT_IDS
  const db = {
    selectFrom(table: string) {
      const log: ProbeLog = { table, wheres: [] }
      probes.push(log)
      const chain = {
        select: () => chain,
        where: (...args: unknown[]) => {
          log.wheres.push(args)
          return chain
        },
        limit: () => chain,
        execute: async () => {
          if (options?.failTables?.includes(table)) throw new Error(`probe failed for ${table}`)
          if (table === 'search_token_entity_types') {
            const nameWhere = log.wheres.find((w) => w[0] === 'name')
            const requested = Array.isArray(nameWhere?.[2]) ? (nameWhere[2] as string[]) : Object.keys(dictMap)
            return requested
              .filter((name) => name in dictMap)
              .map((name) => ({ id: dictMap[name], name }))
          }
          const row = options?.rowsByTable?.[table]
          return row ? [row] : []
        },
        executeTakeFirst: async () => {
          if (options?.failTables?.includes(table)) throw new Error(`probe failed for ${table}`)
          return options?.rowsByTable?.[table]
        },
      }
      return chain
    },
  }
  return { db, probes }
}

function buildAvailability(options?: Parameters<typeof createFakeDb>[0] & { enabled?: boolean }) {
  const { db, probes } = createFakeDb(options)
  const logDebug = jest.fn()
  const applyOrganizationScope = jest.fn((query: SearchTokenProbeQueryBuilder) => query)
  const availability = createSearchTokenAvailability({
    getDb: () => db,
    getConfig: () => ({ enabled: options?.enabled ?? true }),
    applyOrganizationScope,
    logDebug,
  })
  return { availability, probes, logDebug, applyOrganizationScope }
}

const countProbes = (probes: ProbeLog[], table: string) => probes.filter((probe) => probe.table === table).length

describe('hasSearchFilter / isSearchFilterOp', () => {
  test('recognizes like and ilike only', () => {
    expect(isSearchFilterOp('like')).toBe(true)
    expect(isSearchFilterOp('ilike')).toBe(true)
    expect(isSearchFilterOp('eq')).toBe(false)
    expect(hasSearchFilter([{ op: 'eq' }, { op: 'in' }])).toBe(false)
    expect(hasSearchFilter([{ op: 'eq' }, { op: 'ilike' }])).toBe(true)
    expect(hasSearchFilter([])).toBe(false)
  })
})

describe('createSearchTokenAvailability', () => {
  test('staticEnabled probes the table once per instance and rechecks config each call', async () => {
    const { availability, probes } = buildAvailability({
      rowsByTable: { 'information_schema.tables': { one: 1 } },
    })
    await expect(availability.staticEnabled()).resolves.toBe(true)
    await expect(availability.staticEnabled()).resolves.toBe(true)
    expect(countProbes(probes, 'information_schema.tables')).toBe(1)
  })

  test('staticEnabled stops probing for a table once any request of the process found it (#8991)', async () => {
    const first = buildAvailability({ rowsByTable: { 'information_schema.tables': { one: 1 } } })
    await expect(first.availability.staticEnabled()).resolves.toBe(true)
    expect(countProbes(first.probes, 'information_schema.tables')).toBe(1)

    const nextRequest = buildAvailability({ rowsByTable: { 'information_schema.tables': { one: 1 } } })
    await expect(nextRequest.availability.staticEnabled()).resolves.toBe(true)
    expect(countProbes(nextRequest.probes, 'information_schema.tables')).toBe(0)
  })

  test('staticEnabled probes a missing table again on the next request, so a migration that creates it applies without a restart', async () => {
    const missing = buildAvailability({ rowsByTable: {} })
    await expect(missing.availability.staticEnabled()).resolves.toBe(false)

    const afterMigration = buildAvailability({ rowsByTable: { 'information_schema.tables': { one: 1 } } })
    await expect(afterMigration.availability.staticEnabled()).resolves.toBe(true)
    expect(countProbes(afterMigration.probes, 'information_schema.tables')).toBe(1)

    const later = buildAvailability({ rowsByTable: {} })
    await expect(later.availability.staticEnabled()).resolves.toBe(true)
    expect(countProbes(later.probes, 'information_schema.tables')).toBe(0)
  })

  test('staticEnabled short-circuits on disabled config without probing', async () => {
    const { availability, probes } = buildAvailability({ enabled: false })
    await expect(availability.staticEnabled()).resolves.toBe(false)
    expect(probes).toHaveLength(0)
  })

  test('staticEnabled retries after a failed table probe instead of caching the rejection', async () => {
    const options = { rowsByTable: { 'information_schema.tables': { one: 1 } }, failTables: ['information_schema.tables'] }
    const { availability, probes } = buildAvailability(options)
    await expect(availability.staticEnabled()).rejects.toThrow('probe failed')
    options.failTables.length = 0
    await expect(availability.staticEnabled()).resolves.toBe(true)
    expect(countProbes(probes, 'information_schema.tables')).toBe(2)
  })

  test('hasTokens memoizes per (entity, tenant, org) key', async () => {
    const { availability, probes } = buildAvailability({ rowsByTable: { search_tokens: { one: 1 } } })
    const orgScope: OrganizationScope = { ids: ['org1'], includeNull: false }

    await expect(availability.hasTokens('example:todo', 't1', orgScope)).resolves.toBe(true)
    await expect(availability.hasTokens('example:todo', 't1', orgScope)).resolves.toBe(true)
    expect(countProbes(probes, 'search_tokens')).toBe(1)

    await availability.hasTokens('example:todo', 't2', orgScope)
    await availability.hasTokens('example:other', 't1', orgScope)
    await availability.hasTokens('example:todo', 't1', { ids: ['org2'], includeNull: false })
    expect(countProbes(probes, 'search_tokens')).toBe(4)
  })

  test('hasTokens applies the injected organization scope', async () => {
    const { availability, applyOrganizationScope } = buildAvailability()
    const orgScope: OrganizationScope = { ids: ['org1'], includeNull: true }
    await availability.hasTokens('example:todo', 't1', orgScope)
    expect(applyOrganizationScope).toHaveBeenCalledWith(expect.anything(), 'search_tokens.organization_id', orgScope)

    applyOrganizationScope.mockClear()
    await availability.hasTokens('example:todo', 't1', null)
    expect(applyOrganizationScope).not.toHaveBeenCalled()
  })

  test('hasTokens resolves false and logs search:has-tokens-error on probe failure', async () => {
    const { availability, logDebug } = buildAvailability({ failTables: ['search_tokens'] })
    await expect(availability.hasTokens('example:todo', 't1', null)).resolves.toBe(false)
    expect(logDebug).toHaveBeenCalledWith('search:has-tokens-error', expect.objectContaining({
      entity: 'example:todo',
      tenantId: 't1',
      error: expect.stringContaining('probe failed'),
    }))
  })

  test('anySourceHasTokens stops at the first source with tokens and logs each probed source', async () => {
    const { availability, probes, logDebug } = buildAvailability({ rowsByTable: { search_tokens: { one: 1 } } })
    const result = await availability.anySourceHasTokens(
      [
        { entity: 'example:todo', recordIdColumn: 'b.id' },
        { entity: 'example:other', recordIdColumn: 'cfs0.entity_id' },
      ],
      't1',
      null,
    )
    expect(result).toBe(true)
    expect(countProbes(probes, 'search_tokens')).toBe(1)
    expect(logDebug).toHaveBeenCalledTimes(1)
    expect(logDebug).toHaveBeenCalledWith('search:source-has-tokens', expect.objectContaining({
      entity: 'example:todo',
      recordIdColumn: 'b.id',
      hasTokens: true,
    }))
  })

  test('process-level TTL cache serves later resolver instances without re-probing', async () => {
    const first = buildAvailability({ rowsByTable: { search_tokens: { one: 1 } } })
    await expect(first.availability.hasTokens('example:todo', 't1', null)).resolves.toBe(true)
    expect(countProbes(first.probes, 'search_tokens')).toBe(1)

    const second = buildAvailability()
    await expect(second.availability.hasTokens('example:todo', 't1', null)).resolves.toBe(true)
    expect(countProbes(second.probes, 'search_tokens')).toBe(0)
  })

  test('process-level TTL cache expires and can be disabled', async () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
    try {
      const first = buildAvailability()
      await first.availability.hasTokens('example:todo', 't1', null)

      nowSpy.mockReturnValue(1_000_000 + 30_001)
      const second = buildAvailability()
      await second.availability.hasTokens('example:todo', 't1', null)
      expect(countProbes(second.probes, 'search_tokens')).toBe(1)

      process.env.OM_SEARCH_TOKEN_PRESENCE_CACHE_MS = '0'
      const third = buildAvailability()
      await third.availability.hasTokens('example:todo', 't1', null)
      expect(countProbes(third.probes, 'search_tokens')).toBe(1)
    } finally {
      nowSpy.mockRestore()
    }
  })

  test('error-driven false results are not TTL-cached', async () => {
    const first = buildAvailability({ failTables: ['search_tokens'] })
    await expect(first.availability.hasTokens('example:todo', 't1', null)).resolves.toBe(false)

    const second = buildAvailability({ rowsByTable: { search_tokens: { one: 1 } } })
    await expect(second.availability.hasTokens('example:todo', 't1', null)).resolves.toBe(true)
    expect(countProbes(second.probes, 'search_tokens')).toBe(1)
  })

  test('probe uses index-friendly tenant predicates instead of IS NOT DISTINCT FROM', async () => {
    const { availability, probes } = buildAvailability()
    await availability.hasTokens('example:todo', 't1', null)
    await availability.hasTokens('example:todo', null, null)
    const [scoped, global] = probes.filter((probe) => probe.table === 'search_tokens')
    expect(scoped.wheres).toContainEqual(['tenant_id', '=', 't1'])
    expect(global.wheres).toContainEqual(['tenant_id', 'is', null])
  })

  test('hasTokens short-circuits to false with zero search_tokens SQL when entity type is absent from compact dictionary', async () => {
    const { availability, probes } = buildAvailability({
      rowsByTable: { search_tokens: { one: 1 } },
      dictIds: {},
    })
    await expect(availability.hasTokens('example:never_indexed', 't1', null)).resolves.toBe(false)
    expect(countProbes(probes, 'search_tokens')).toBe(0)
  })

  test('anySourceHasTokens sweeps all sources when none has tokens, sharing the memo with hasTokens', async () => {
    const { availability, probes } = buildAvailability()
    const sources = [
      { entity: 'example:todo', recordIdColumn: 'b.id' },
      { entity: 'example:other', recordIdColumn: 'cfs0.entity_id' },
    ]
    await expect(availability.anySourceHasTokens(sources, 't1', null)).resolves.toBe(false)
    expect(countProbes(probes, 'search_tokens')).toBe(2)

    await expect(availability.hasTokens('example:todo', 't1', null)).resolves.toBe(false)
    expect(countProbes(probes, 'search_tokens')).toBe(2)
  })
})

type RecordedStatement = { sql: string; parameters: readonly unknown[] }

function createRecordingKysely(options: {
  respond?: (statement: RecordedStatement) => Record<string, unknown>[]
}) {
  const statements: RecordedStatement[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      const statement = { sql: compiled.sql, parameters: compiled.parameters }
      statements.push(statement)
      return { rows: (options.respond?.(statement) ?? []) as R[] }
    },
    async *streamQuery() {
      throw new Error('[internal] streaming is not used by the probe')
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => { statements.push({ sql: 'begin', parameters: [] }) },
    commitTransaction: async () => { statements.push({ sql: 'commit', parameters: [] }) },
    rollbackTransaction: async () => { statements.push({ sql: 'rollback', parameters: [] }) },
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  const db = new Kysely<Record<string, Record<string, unknown>>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

function availabilityOver(db: object) {
  return createSearchTokenAvailability({
    getDb: () => db as SearchTokenProbeDb,
    getConfig: () => ({ enabled: true }),
    applyOrganizationScope: (query, column, scope) => query.where(column, 'in', scope.ids),
    logDebug: jest.fn(),
  })
}

const isProbe = (statement: RecordedStatement) => statement.sql.includes('from "search_tokens"')
const isDictLookup = (statement: RecordedStatement) => statement.sql.includes('from "search_token_entity_types"')

function respondWithDefaultDict(
  statement: RecordedStatement,
  custom?: (statement: RecordedStatement) => Record<string, unknown>[],
): Record<string, unknown>[] {
  if (isDictLookup(statement)) {
    return Object.entries(DEFAULT_DICT_IDS).map(([name, id]) => ({ id, name }))
  }
  return custom?.(statement) ?? []
}

describe('presence probe planner settings (#11482)', () => {
  test('outside a transaction the probe runs in its own transaction with seq scans off and a statement timeout', async () => {
    const { db, statements } = createRecordingKysely({
      respond: (statement) => respondWithDefaultDict(statement, (s) => (isProbe(s) ? [{ one: 1 }] : [])),
    })
    await expect(availabilityOver(db).hasTokens('example:todo', 't1', { ids: ['o1'], includeNull: false })).resolves.toBe(true)

    const txStatements = statements.filter((statement) => !isDictLookup(statement))
    expect(txStatements.map((statement) => statement.sql)).toEqual([
      'begin',
      `select set_config('enable_seqscan', 'off', true), set_config('statement_timeout', $1, true)`,
      expect.stringContaining('from "search_tokens"'),
      'commit',
    ])
    expect(txStatements[1].parameters).toEqual(['1000ms'])
    expect(txStatements[2].sql).toContain('entity_type = $1::smallint')
    expect(txStatements[2].parameters).toEqual([1, 't1', 'o1', 1])
  })

  test('in legacy_v1 mode entity_type is bound without ::smallint cast', async () => {
    setSearchTokenStorageModeForTests('legacy_v1')
    const { db, statements } = createRecordingKysely({
      respond: (statement) => (isProbe(statement) ? [{ one: 1 }] : []),
    })
    await expect(availabilityOver(db).hasTokens('example:todo', 't1', null)).resolves.toBe(true)

    const probeStatement = statements.find(isProbe)
    expect(probeStatement).toBeDefined()
    expect(probeStatement!.sql).toContain('"entity_type" = $1')
    expect(probeStatement!.sql).not.toContain('::smallint')
    expect(probeStatement!.parameters).toEqual(['example:todo', 't1', 1])
  })

  test('a failing probe outside a transaction rolls back its own transaction and resolves false', async () => {
    const { db, statements } = createRecordingKysely({
      respond: (statement) => respondWithDefaultDict(statement, (s) => {
        if (isProbe(s)) throw new Error('canceling statement due to statement timeout')
        return []
      }),
    })
    await expect(availabilityOver(db).hasTokens('example:todo', 't1', null)).resolves.toBe(false)
    expect(statements.at(-1)?.sql).toBe('rollback')
  })

  test('inside a caller transaction the previous enable_seqscan is restored and no timeout is set', async () => {
    const { db, statements } = createRecordingKysely({
      respond: (statement) => respondWithDefaultDict(statement, (s) => {
        if (s.sql.includes('current_setting')) return [{ previous: 'on' }]
        return []
      }),
    })
    const found = await db.transaction().execute((trx) => availabilityOver(trx).hasTokens('example:todo', null, null))

    expect(found).toBe(false)
    const txStatements = statements.filter((statement) => !isDictLookup(statement))
    expect(txStatements.map((statement) => statement.sql)).toEqual([
      'begin',
      `select current_setting('enable_seqscan') as previous`,
      `select set_config('enable_seqscan', 'off', true)`,
      expect.stringContaining('from "search_tokens"'),
      `select set_config('enable_seqscan', $1, true)`,
      'commit',
    ])
    expect(txStatements[4].parameters).toEqual(['on'])
    expect(txStatements.some((statement) => statement.sql.includes('statement_timeout'))).toBe(false)
  })

  test('concurrent probes inside one caller transaction never leave seq scans disabled', async () => {
    let enableSeqscan = 'on'
    const { db } = createRecordingKysely({
      respond: (statement) => respondWithDefaultDict(statement, (s) => {
        if (s.sql.includes('current_setting')) return [{ previous: enableSeqscan }]
        if (s.sql === `select set_config('enable_seqscan', 'off', true)`) enableSeqscan = 'off'
        if (s.sql === `select set_config('enable_seqscan', $1, true)`) enableSeqscan = String(s.parameters[0])
        return []
      }),
    })
    await db.transaction().execute(async (trx) => {
      const availability = availabilityOver(trx)
      await Promise.all([
        availability.hasTokens('example:first', 't1', null),
        availability.hasTokens('example:second', 't1', null),
        availability.hasTokens('example:third', 't1', null),
      ])
    })
    expect(enableSeqscan).toBe('on')
  })

  test('inside a caller transaction a failing probe still attempts the restore and rethrows instead of returning false', async () => {
    const { db, statements } = createRecordingKysely({
      respond: (statement) => respondWithDefaultDict(statement, (s) => {
        if (s.sql.includes('current_setting')) return [{ previous: 'off' }]
        if (isProbe(s)) throw new Error('probe failed')
        return []
      }),
    })
    await expect(
      db.transaction().execute((trx) => availabilityOver(trx).hasTokens('example:todo', 't1', null)),
    ).rejects.toThrow('probe failed')

    const restore = statements.find((statement) => statement.sql === `select set_config('enable_seqscan', $1, true)`)
    expect(restore?.parameters).toEqual(['off'])
    expect(statements.at(-1)?.sql).toBe('rollback')
  })
})
