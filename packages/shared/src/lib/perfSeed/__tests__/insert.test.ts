import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import {
  buildPerfSeedLockKeys,
  chunkSizeFor,
  collectColumns,
  countByColumnValues,
  countScopedRows,
  insertRows,
  inspectTableSchemas,
  MAX_PARAMETERS_PER_STATEMENT,
  selectRowsByIds,
  withPerfSeedLock,
} from '../insert'
import type { PerfSeedDatabase, PerfSeedDb, SeedScope } from '../types'

const SCOPE: SeedScope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

type RecordedQuery = {
  sql: string
  parameters: readonly unknown[]
}

function createFakeDb(
  handler?: (query: CompiledQuery) => QueryResult<unknown>,
): { db: PerfSeedDb; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
      queries.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters })
      if (handler) {
        return handler(compiledQuery) as QueryResult<R>
      }
      return { rows: [] }
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      return
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<PerfSeedDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('perfSeed insert', () => {
  it('calculates columns and parameter-bounded chunk sizes accurately', () => {
    expect(MAX_PARAMETERS_PER_STATEMENT).toBe(30_000)
    expect(collectColumns([{ id: '1', name: 'A' }, { id: '2', extra: true }])).toEqual(['id', 'name', 'extra'])
    expect(chunkSizeFor(10)).toBe(3000)
    expect(chunkSizeFor(30_001)).toBe(1)
    expect(chunkSizeFor(0)).toBe(30_000)
  })

  it('inserts rows in chunks with default, column, composite, constraint, and no onConflict clauses', async () => {
    const { db, queries } = createFakeDb()
    expect(await insertRows(db, 'items', [])).toBe(0)
    expect(queries).toHaveLength(0)

    const rows = [
      { id: '1', code: 'A', label: 'One' },
      { id: '2', code: 'B', label: 'Two' },
      { id: '3', code: 'C', label: 'Three' },
    ]

    await insertRows(db, 'items', rows, { maxParameters: 6 })
    expect(queries).toHaveLength(2)
    expect(queries[0].sql).toContain('insert into "items" ("id", "code", "label") values ($1, $2, $3), ($4, $5, $6) on conflict do nothing')
    expect(queries[0].parameters).toEqual(['1', 'A', 'One', '2', 'B', 'Two'])
    expect(queries[1].parameters).toEqual(['3', 'C', 'Three'])

    queries.length = 0
    await insertRows(db, 'items', [rows[0]], { onConflict: { columns: ['id'] } })
    expect(queries[0].sql).toContain('on conflict ("id") do nothing')

    queries.length = 0
    await insertRows(db, 'item_tags', [{ item_id: '1', tag_id: 't1' }], {
      onConflict: { columns: ['item_id', 'tag_id'] },
    })
    expect(queries[0].sql).toContain('on conflict ("item_id", "tag_id") do nothing')

    queries.length = 0
    await insertRows(db, 'items', [rows[0]], {
      onConflict: { constraint: 'uq_items_code' },
    })
    expect(queries[0].sql).toContain('on conflict on constraint "uq_items_code" do nothing')

    queries.length = 0
    await insertRows(db, 'items', [rows[0]], { onConflict: { mode: 'none' } })
    expect(queries[0].sql).not.toContain('on conflict')

    await expect(
      insertRows(db, 'items', [rows[0]], { onConflict: { columns: ['id'], constraint: 'uq_items_id' } }),
    ).rejects.toThrow(/both columns and constraint/)
    await expect(
      insertRows(db, 'items', [rows[0]], { onConflict: { columns: [] } }),
    ).rejects.toThrow(/at least one column/)
  })

  it('acquires parameterized PostgreSQL session advisory locks and restores idle_session_timeout', async () => {
    expect(
      buildPerfSeedLockKeys({ moduleName: 'catalog', scope: SCOPE, outDir: '/tmp/out', extraKeys: ['extra:1'] }),
    ).toEqual([
      `catalog.seed-perf:scope:${SCOPE.tenantId}:${SCOPE.organizationId}`,
      'catalog.seed-perf:output:/tmp/out',
      'extra:1',
    ])

    const { db, queries } = createFakeDb((query) => {
      if (query.sql.includes("current_setting('idle_session_timeout')")) {
        return { rows: [{ timeout: '120s' }] }
      }
      if (query.sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: true }] }
      }
      return { rows: [] }
    })

    const result = await withPerfSeedLock(
      db,
      { moduleName: 'sales', scope: SCOPE, outDir: '/tmp/sales-out' },
      async () => 'done',
    )
    expect(result).toBe('done')
    expect(queries.map((q) => q.sql)).toEqual([
      "select current_setting('idle_session_timeout') as timeout",
      'select pg_try_advisory_lock(hashtextextended($1, 0)) as locked',
      'select pg_try_advisory_lock(hashtextextended($1, 0)) as locked',
      "select set_config('idle_session_timeout', '0', false)",
      'select pg_advisory_unlock(hashtextextended(key, 0)) from unnest($1::text[]) as keys(key)',
      "select set_config('idle_session_timeout', $1, false)",
    ])
    expect(queries[5].parameters).toEqual(['120s'])
  })

  it('returns null and unlocks partially held locks when a second lock key is contended', async () => {
    let lockCalls = 0
    const { db, queries } = createFakeDb((query) => {
      if (query.sql.includes("current_setting('idle_session_timeout')")) {
        return { rows: [{ timeout: '60s' }] }
      }
      if (query.sql.includes('pg_try_advisory_lock')) {
        lockCalls += 1
        return { rows: [{ locked: lockCalls === 1 }] }
      }
      return { rows: [] }
    })

    const run = jest.fn(async () => 'should-not-run')
    const outcome = await withPerfSeedLock(
      db,
      { moduleName: 'customers', scope: SCOPE, outDir: '/tmp/customers-out' },
      run,
    )
    expect(outcome).toBeNull()
    expect(run).not.toHaveBeenCalled()
    const unlockQuery = queries.find((q) => q.sql.includes('pg_advisory_unlock'))
    expect(unlockQuery?.parameters).toEqual([
      [`customers.seed-perf:scope:${SCOPE.tenantId}:${SCOPE.organizationId}`],
    ])
    expect(queries.some((q) => q.sql.includes("set_config('idle_session_timeout'"))).toBe(false)
  })

  it('introspects columns, jsonb/json columns, and softDeleteTables from information_schema.columns', async () => {
    const { db, queries } = createFakeDb(() => ({
      rows: [
        { table_name: 'sales_orders', column_name: 'id', data_type: 'uuid' },
        { table_name: 'sales_orders', column_name: 'customer_snapshot', data_type: 'jsonb' },
        { table_name: 'sales_orders', column_name: 'metadata', data_type: 'json' },
        { table_name: 'sales_orders', column_name: 'deleted_at', data_type: 'timestamp with time zone' },
        { table_name: 'sales_document_tag_assignments', column_name: 'id', data_type: 'uuid' },
      ],
    }))

    const schema = await inspectTableSchemas(db, ['sales_orders', 'sales_document_tag_assignments', 'sales_orders'])
    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toEqual(['sales_orders', 'sales_document_tag_assignments'])
    expect(Array.from(schema.columns.get('sales_orders') ?? [])).toEqual([
      'id',
      'customer_snapshot',
      'metadata',
      'deleted_at',
    ])
    expect(Array.from(schema.jsonbColumns.get('sales_orders') ?? [])).toEqual(['customer_snapshot', 'metadata'])
    expect(schema.jsonbColumns.has('sales_document_tag_assignments')).toBe(false)
    expect(schema.softDeleteTables.has('sales_orders')).toBe(true)
    expect(schema.softDeleteTables.has('sales_document_tag_assignments')).toBe(false)
  })

  it('supports org/tenant scopeMode, auto deleted_at filtering, custom predicates, and scoped lookups', async () => {
    const schema = {
      columns: new Map([
        ['sales_orders', new Set(['id', 'tenant_id', 'organization_id', 'deleted_at', 'order_number'])],
        ['sales_document_tags', new Set(['id', 'tenant_id', 'organization_id', 'slug'])],
      ]),
      jsonbColumns: new Map<string, Set<string>>(),
      softDeleteTables: new Set(['sales_orders']),
    }
    const { db, queries } = createFakeDb((query) => {
      if (query.sql.startsWith('select count(*)')) return { rows: [{ total: '42' }] }
      return { rows: [{ id: 'row-1' }] }
    })

    expect(await countScopedRows(db, 'sales_orders', SCOPE, { schema })).toBe(42)
    expect(queries[0].sql).toBe(
      'select count(*) as total from "sales_orders" where tenant_id = $1 and organization_id = $2 and deleted_at is null',
    )
    expect(queries[0].parameters).toEqual([SCOPE.tenantId, SCOPE.organizationId])

    queries.length = 0
    await countScopedRows(db, 'sales_orders', SCOPE, { schema, scopeMode: 'tenant', includeDeleted: true })
    expect(queries[0].sql).toBe('select count(*) as total from "sales_orders" where tenant_id = $1')
    expect(queries[0].parameters).toEqual([SCOPE.tenantId])

    queries.length = 0
    await countScopedRows(db, 'sales_document_tags', SCOPE, { schema })
    expect(queries[0].sql).toBe(
      'select count(*) as total from "sales_document_tags" where tenant_id = $1 and organization_id = $2',
    )

    queries.length = 0
    await countScopedRows(db, 'customer_deal_people', SCOPE, {
      predicate: {
        from: sql`customer_deal_people as link join customer_deals as deal on deal.id = link.deal_id`,
        where: sql`deal.tenant_id = ${SCOPE.tenantId} and deal.organization_id = ${SCOPE.organizationId}`,
      },
    })
    expect(queries[0].sql).toContain('join customer_deals as deal on deal.id = link.deal_id')

    queries.length = 0
    await countByColumnValues(db, 'sales_orders', 'order_number', SCOPE, ['ORD-1', 'ORD-2'], { schema })
    expect(queries[0].sql).toBe(
      'select count(*) as total from "sales_orders" where tenant_id = $1 and organization_id = $2 and deleted_at is null and "order_number" in ($3, $4)',
    )
    expect(queries[0].parameters).toEqual([SCOPE.tenantId, SCOPE.organizationId, 'ORD-1', 'ORD-2'])

    queries.length = 0
    const rows = await selectRowsByIds(db, 'sales_orders', SCOPE, ['row-1'], { schema })
    expect(rows).toEqual([{ id: 'row-1' }])
    expect(queries[0].sql).toBe(
      'select * from "sales_orders" where tenant_id = $1 and organization_id = $2 and deleted_at is null and "id" in ($3)',
    )
  })
})
