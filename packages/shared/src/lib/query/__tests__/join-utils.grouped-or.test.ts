import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
  type RawBuilder,
} from 'kysely'
import { BasicQueryEngine, clearColumnExistsCache } from '../engine'
import {
  applyJoinFilters,
  buildGroupedJoinFilterPredicates,
  normalizeFilters,
  partitionFilters,
  resolveJoins,
  type JoinFilter,
  type ResolvedJoin,
} from '../join-utils'
import type { FilterOp, QueryJoinEdge } from '../types'

function createCompilingDb(): Kysely<any> {
  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

function applyBasicOp(builder: any, column: string, op: FilterOp, value?: unknown): any {
  switch (op) {
    case 'eq':
      return value === null ? builder.where(column, 'is', null) : builder.where(column, '=', value)
    case 'ne':
      return value === null ? builder.where(column, 'is not', null) : builder.where(column, '!=', value)
    case 'ilike':
      return builder.where(column, 'ilike', value)
    case 'in':
      return builder.where(column, 'in', value as any[])
    default:
      return builder.where(column, '=', value)
  }
}

const PRICE_JOINS: QueryJoinEdge[] = [
  {
    alias: 'price_product',
    table: 'catalog_products',
    entityId: 'catalog:catalog_product',
    from: { field: 'product_id' },
    to: { field: 'id' },
  },
  {
    alias: 'price_variant',
    table: 'catalog_product_variants',
    entityId: 'catalog:catalog_product_variant',
    from: { field: 'variant_id' },
    to: { field: 'id' },
  },
  {
    alias: 'price_variant_product',
    table: 'catalog_products',
    entityId: 'catalog:catalog_product',
    from: { alias: 'price_variant', field: 'product_id' },
    to: { field: 'id' },
  },
  {
    alias: 'price_variant_product_inner',
    table: 'catalog_products',
    entityId: 'catalog:catalog_product',
    from: { alias: 'price_variant', field: 'product_id' },
    to: { field: 'id' },
    type: 'inner',
  },
]

function makeJoinFixture() {
  const resolved = resolveJoins('catalog_product_prices', PRICE_JOINS, () => null)
  const joinMap = new Map<string, ResolvedJoin>(resolved.map((j) => [j.alias, j]))
  const aliasTables = new Map<string, string>(resolved.map((j) => [j.alias, j.table]))
  return { joinMap, aliasTables }
}

function compilePredicate(db: Kysely<any>, predicate: RawBuilder<boolean>): CompiledQuery {
  return db
    .selectFrom('catalog_product_prices as b')
    .select('b.id')
    .where(predicate)
    .compile()
}

describe('buildGroupedJoinFilterPredicates — decorrelated $or join predicates (#13730)', () => {
  const db = createCompilingDb()
  const { joinMap, aliasTables } = makeJoinFixture()

  const buildPredicates = async (
    groupedJoinFilters: Map<string, Map<string, JoinFilter[]>>,
    opts?: {
      qualifyBase?: (column: string) => string
      columnExists?: (table: string, column: string) => boolean
      applyAliasScope?: (builder: any, alias: string, table: string) => any
    },
  ) =>
    buildGroupedJoinFilterPredicates({
      db,
      baseTable: 'catalog_product_prices',
      joinMap,
      groupedJoinFilters,
      aliasTables,
      qualifyBase: opts?.qualifyBase ?? ((col) => `b.${col}`),
      applyAliasScope: opts?.applyAliasScope ?? ((builder, alias) => builder.where(`${alias}.tenant_id`, '=', 't1')),
      applyFilterOp: applyBasicOp,
      columnExists: opts?.columnExists ?? (() => true),
    })

  test('single-alias positive $or join compiles to uncorrelated IN without om_grouped_join', async () => {
    const filters = normalizeFilters({
      $or: [
        { kind: { $ilike: '%widget%' } },
        { 'price_product.title': { $ilike: '%widget%' } },
      ],
    })
    const { groupedJoinFilters } = partitionFilters('catalog_product_prices', filters, joinMap)
    const predicates = await buildPredicates(groupedJoinFilters)

    expect(predicates.size).toBe(1)
    const [, pred] = Array.from(predicates.entries())[0]
    const compiled = compilePredicate(db, pred)

    expect(compiled.sql).not.toContain('om_grouped_join')
    expect(compiled.sql).not.toMatch(/exists\s*\(\s*select\s+1/i)
    expect(compiled.sql).toContain(
      '"b"."product_id" in (select "price_product"."id" from "catalog_products" as "price_product" where "price_product"."tenant_id" = $1 and "price_product"."title" ilike $2)',
    )
    expect(compiled.parameters).toEqual(['t1', '%widget%'])
  })

  test('multi-hop positive $or join (price_variant -> price_variant_product) compiles to uncorrelated IN preserving join type', async () => {
    const filters = normalizeFilters({
      $or: [
        { 'price_variant_product.title': { $ilike: '%widget%' } },
        { 'price_variant_product_inner.sku': { $ilike: '%SKU%' } },
      ],
    })
    const { groupedJoinFilters } = partitionFilters('catalog_product_prices', filters, joinMap)
    const predicates = await buildPredicates(groupedJoinFilters)

    expect(predicates.size).toBe(2)
    const [leftPred, innerPred] = Array.from(predicates.values())
    const leftCompiled = compilePredicate(db, leftPred)
    const innerCompiled = compilePredicate(db, innerPred)

    expect(leftCompiled.sql).not.toContain('om_grouped_join')
    expect(leftCompiled.sql).not.toContain('"price_variant"."id" = "b"."variant_id"')
    expect(leftCompiled.sql).toContain(
      '"b"."variant_id" in (select "price_variant"."id" from "catalog_product_variants" as "price_variant" left join "catalog_products" as "price_variant_product" on "price_variant_product"."id" = "price_variant"."product_id"',
    )

    expect(innerCompiled.sql).not.toContain('om_grouped_join')
    expect(innerCompiled.sql).not.toContain('"price_variant"."id" = "b"."variant_id"')
    expect(innerCompiled.sql).toContain(
      '"b"."variant_id" in (select "price_variant"."id" from "catalog_product_variants" as "price_variant" inner join "catalog_products" as "price_variant_product_inner" on "price_variant_product_inner"."id" = "price_variant"."product_id"',
    )
  })

  test('multi-alias same-group AND inside $or joins alias predicates with AND inside parentheses', async () => {
    const filters = normalizeFilters({
      $or: [
        { kind: { $ilike: '%widget%' } },
        {
          'price_variant.deleted_at': null,
          'price_variant_product.deleted_at': null,
          'price_variant_product.title': { $ilike: '%widget%' },
        },
      ],
    })
    const { groupedJoinFilters } = partitionFilters('catalog_product_prices', filters, joinMap)
    const predicates = await buildPredicates(groupedJoinFilters)

    expect(predicates.size).toBe(1)
    const [, pred] = Array.from(predicates.entries())[0]
    const compiled = compilePredicate(db, pred)

    expect(compiled.sql).not.toContain('om_grouped_join')
    expect(compiled.sql).not.toMatch(/exists\s*\(/i)
    expect(compiled.sql).toMatch(
      /where \("b"\."variant_id" in \(select "price_variant"\."id" from "catalog_product_variants" as "price_variant" .+\) and "b"\."variant_id" in \(select "price_variant"\."id" from "catalog_product_variants" as "price_variant" left join "catalog_products" as "price_variant_product" .+\)\)$/,
    )
  })

  test('$exists: false keeps correlated NOT EXISTS to preserve SQL NULL FK semantics', async () => {
    const filters = normalizeFilters({
      $or: [
        { 'price_product.id': { $exists: false } },
        { 'price_variant.sku': { $ilike: '%ABC%' } },
      ],
    })
    const { groupedJoinFilters } = partitionFilters('catalog_product_prices', filters, joinMap)
    const predicates = await buildPredicates(groupedJoinFilters)

    expect(predicates.size).toBe(2)
    const [negatedPred, positivePred] = Array.from(predicates.values())
    const negatedCompiled = compilePredicate(db, negatedPred)
    const positiveCompiled = compilePredicate(db, positivePred)

    expect(negatedCompiled.sql).not.toContain('om_grouped_join')
    expect(negatedCompiled.sql).toContain(
      'not exists (select 1 as "one" from "catalog_products" as "price_product" where "price_product"."tenant_id" = $1 and "price_product"."id" = "b"."product_id")',
    )
    expect(negatedCompiled.sql).not.toContain(' not in ')

    expect(positiveCompiled.sql).not.toContain('om_grouped_join')
    expect(positiveCompiled.sql).toContain(
      '"b"."variant_id" in (select "price_variant"."id" from "catalog_product_variants" as "price_variant" where "price_variant"."tenant_id" = $1 and "price_variant"."sku" ilike $2)',
    )
  })

  test('$exists: true emits uncorrelated IN predicate', async () => {
    const filters = normalizeFilters({
      $or: [
        { 'price_product.id': { $exists: true } },
        { kind: { $eq: 'sale' } },
      ],
    })
    const { groupedJoinFilters } = partitionFilters('catalog_product_prices', filters, joinMap)
    const predicates = await buildPredicates(groupedJoinFilters)

    expect(predicates.size).toBe(1)
    const [, pred] = Array.from(predicates.entries())[0]
    const compiled = compilePredicate(db, pred)

    expect(compiled.sql).not.toContain('om_grouped_join')
    expect(compiled.sql).toContain(
      '"b"."product_id" in (select "price_product"."id" from "catalog_products" as "price_product" where "price_product"."tenant_id" = $1)',
    )
  })

  test('same-group combination of $exists: false and positive alias emits NOT EXISTS AND IN', async () => {
    const filters = normalizeFilters({
      $or: [
        { 'price_product.id': { $exists: false }, 'price_variant.sku': { $ilike: '%ABC%' } },
        { kind: { $eq: 'list' } },
      ],
    })
    const { groupedJoinFilters } = partitionFilters('catalog_product_prices', filters, joinMap)
    const predicates = await buildPredicates(groupedJoinFilters)

    const [, pred] = Array.from(predicates.entries())[0]
    const compiled = compilePredicate(db, pred)

    expect(compiled.sql).not.toContain('om_grouped_join')
    expect(compiled.sql).toContain('not exists (select 1 as "one" from "catalog_products" as "price_product"')
    expect(compiled.sql).toContain('"price_product"."id" = "b"."product_id"')
    expect(compiled.sql).toContain(' and "b"."variant_id" in (select "price_variant"."id" from "catalog_product_variants" as "price_variant"')
  })

  test('top-level applyJoinFilters retains correlated EXISTS / NOT EXISTS semantics', async () => {
    const filters = normalizeFilters({
      'price_product.title': { $ilike: '%widget%' },
      'price_variant.id': { $exists: false },
    })
    const { joinFilters } = partitionFilters('catalog_product_prices', filters, joinMap)
    const q = await applyJoinFilters({
      db,
      baseTable: 'catalog_product_prices',
      builder: db.selectFrom('catalog_product_prices as b').select('b.id'),
      joinMap,
      joinFilters,
      aliasTables,
      qualifyBase: (col) => `b.${col}`,
      applyAliasScope: (builder, alias) => builder.where(`${alias}.tenant_id`, '=', 't1'),
      applyFilterOp: applyBasicOp,
      columnExists: () => true,
    })
    const compiled = q.compile()
    expect(compiled.sql).toContain('exists (select 1 as "one" from "catalog_products" as "price_product"')
    expect(compiled.sql).toContain('"price_product"."id" = "b"."product_id"')
    expect(compiled.sql).toContain('not exists (select 1 as "one" from "catalog_product_variants" as "price_variant"')
    expect(compiled.sql).toContain('"price_variant"."id" = "b"."variant_id"')
  })

  test('rejects unresolved join chain or missing column with TypeError', async () => {
    const missingChain = new Map<string, Map<string, JoinFilter[]>>([
      ['or_0', new Map([['unknown_alias', [{ alias: 'unknown_alias', column: 'id', op: 'eq', value: '1' }]]])],
    ])
    await expect(buildPredicates(missingChain)).rejects.toThrow(TypeError)

    const missingCol = new Map<string, Map<string, JoinFilter[]>>([
      ['or_0', new Map([['price_product', [{ alias: 'price_product', column: 'nonexistent', op: 'eq', value: '1' }]]])],
    ])
    await expect(buildPredicates(missingCol, { columnExists: (_t, c) => c !== 'nonexistent' })).rejects.toThrow(TypeError)
  })
})

describe('BasicQueryEngine — compiled SQL for grouped $or join queries (#13730)', () => {
  beforeEach(() => {
    clearColumnExistsCache()
  })

  test('compiles 1-hop, 2-hop, multi-alias AND, and $exists: false without om_grouped_join on data and count queries', async () => {
    const db = createCompilingDb()
    const executedSql: string[] = []
    const columns = [
      { table_name: 'catalog_product_prices', column_name: 'id', data_type: 'uuid' },
      { table_name: 'catalog_product_prices', column_name: 'tenant_id', data_type: 'uuid' },
      { table_name: 'catalog_product_prices', column_name: 'organization_id', data_type: 'uuid' },
      { table_name: 'catalog_product_prices', column_name: 'deleted_at', data_type: 'timestamptz' },
      { table_name: 'catalog_product_prices', column_name: 'kind', data_type: 'text' },
      { table_name: 'catalog_product_prices', column_name: 'product_id', data_type: 'uuid' },
      { table_name: 'catalog_product_prices', column_name: 'variant_id', data_type: 'uuid' },
      { table_name: 'catalog_products', column_name: 'id', data_type: 'uuid' },
      { table_name: 'catalog_products', column_name: 'tenant_id', data_type: 'uuid' },
      { table_name: 'catalog_products', column_name: 'organization_id', data_type: 'uuid' },
      { table_name: 'catalog_products', column_name: 'deleted_at', data_type: 'timestamptz' },
      { table_name: 'catalog_products', column_name: 'title', data_type: 'text' },
      { table_name: 'catalog_product_variants', column_name: 'id', data_type: 'uuid' },
      { table_name: 'catalog_product_variants', column_name: 'tenant_id', data_type: 'uuid' },
      { table_name: 'catalog_product_variants', column_name: 'organization_id', data_type: 'uuid' },
      { table_name: 'catalog_product_variants', column_name: 'deleted_at', data_type: 'timestamptz' },
      { table_name: 'catalog_product_variants', column_name: 'product_id', data_type: 'uuid' },
      { table_name: 'catalog_product_variants', column_name: 'sku', data_type: 'text' },
    ]

    jest.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (compiled: CompiledQuery) => {
      executedSql.push(compiled.sql)
      if (compiled.sql.includes('information_schema')) {
        if (compiled.sql.includes('column_name')) {
          const tableName = compiled.parameters.find((p) => columns.some((c) => c.table_name === p))
          const colName = compiled.parameters.find((p) => columns.some((c) => c.column_name === p && c.table_name === tableName))
          const matched = columns.filter((c) =>
            (!tableName || c.table_name === tableName) && (!colName || c.column_name === colName),
          )
          return { rows: matched }
        }
        return { rows: [] }
      }
      if (/count\(\*\)/i.test(compiled.sql)) {
        return { rows: [{ count: '0' }] }
      }
      return { rows: [] }
    })

    const engine = new BasicQueryEngine({} as any, () => db)
    await engine.query('catalog:catalog_product_price', {
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      fields: ['id', 'kind'],
      joins: PRICE_JOINS.slice(0, 3),
      filters: {
        $or: [
          { kind: { $ilike: '%widget%' } },
          { 'price_product.deleted_at': null, 'price_product.title': { $ilike: '%widget%' } },
          { 'price_variant.deleted_at': null, 'price_variant.sku': { $ilike: '%widget%' } },
          {
            'price_variant.deleted_at': null,
            'price_variant_product.deleted_at': null,
            'price_variant_product.title': { $ilike: '%widget%' },
          },
          { 'price_product.id': { $exists: false } },
        ],
      },
    })

    const priceQueries = executedSql.filter((s) => s.includes('from "catalog_product_prices"'))
    expect(priceQueries.length).toBeGreaterThanOrEqual(2)
    for (const q of priceQueries) {
      expect(q).not.toContain('om_grouped_join')
      expect(q).toContain('"catalog_product_prices"."product_id" in (select "price_product"."id" from "catalog_products" as "price_product"')
      expect(q).toContain('"catalog_product_prices"."variant_id" in (select "price_variant"."id" from "catalog_product_variants" as "price_variant"')
      expect(q).toContain('left join "catalog_products" as "price_variant_product" on "price_variant_product"."id" = "price_variant"."product_id"')
      expect(q).toContain('not exists (select 1 as "one" from "catalog_products" as "price_product"')
      expect(q).toContain('"price_product"."id" = "catalog_product_prices"."product_id"')
    }
  })
})
