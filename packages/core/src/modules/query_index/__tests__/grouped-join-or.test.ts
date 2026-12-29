import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { BasicQueryEngine, clearColumnExistsCache } from '@open-mercato/shared/lib/query/engine'
import type { QueryJoinEdge } from '@open-mercato/shared/lib/query/types'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import {
  HybridQueryEngine,
  clearBaseColumnsCache,
  clearBaseTableExistsCache,
} from '../lib/engine'

const JOINS: QueryJoinEdge[] = [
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
]

const TABLE_COLUMNS = [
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

describe('HybridQueryEngine — decorrelated grouped $or join predicates (#13730)', () => {
  beforeEach(() => {
    clearColumnExistsCache()
    clearBaseColumnsCache()
    clearBaseTableExistsCache()
    clearSearchTokenPresenceCache()
    setSearchTokenStorageModeForTests('legacy_v1')
  })

  afterAll(() => {
    setSearchTokenStorageModeForTests(null)
  })

  test('compiles 1-hop, 2-hop, multi-alias AND, and $exists: false without om_grouped_join', async () => {
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })

    const executedSql: string[] = []
    jest.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (compiled: CompiledQuery) => {
      executedSql.push(compiled.sql)
      if (compiled.sql.includes('from "custom_entities"')) {
        return { rows: [] }
      }
      if (compiled.sql.includes('from "entity_indexes"') && !compiled.sql.includes('from "catalog_product_prices"')) {
        if (/count\(\*\)/i.test(compiled.sql)) return { rows: [{ count: '1' }] }
        return { rows: [{ one: 1 }] }
      }
      if (compiled.sql.includes('"information_schema"."tables"')) {
        const tableName = compiled.parameters.find((p) =>
          p === 'catalog_product_prices' || p === 'catalog_products' || p === 'catalog_product_variants',
        )
        return { rows: tableName ? [{ table_name: tableName }] : [] }
      }
      if (compiled.sql.includes('"information_schema"."columns"')) {
        const tableName = compiled.parameters.find((p) => TABLE_COLUMNS.some((c) => c.table_name === p))
        const colName = compiled.parameters.find((p) => TABLE_COLUMNS.some((c) => c.column_name === p && c.table_name === tableName))
        const matched = TABLE_COLUMNS.filter((c) =>
          (!tableName || c.table_name === tableName) && (!colName || c.column_name === colName),
        )
        return { rows: matched }
      }
      if (/count\(\*\)/i.test(compiled.sql)) {
        return { rows: [{ count: '0' }] }
      }
      return { rows: [] }
    })

    const fallback = new BasicQueryEngine({} as any, () => db)
    const engine = new HybridQueryEngine({ getKysely: () => db } as any, fallback)

    await engine.query('catalog:catalog_product_price', {
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      fields: ['id', 'kind'],
      joins: JOINS,
      filters: {
        $or: [
          { kind: { $ilike: '%widget%' } },
          { 'price_product.deleted_at': null, 'price_product.title': { $ilike: '%widget%' } },
          {
            'price_variant.deleted_at': null,
            'price_variant_product.deleted_at': null,
            'price_variant_product.title': { $ilike: '%widget%' },
          },
          { 'price_product.id': { $exists: false } },
        ],
      },
    })

    const priceQueries = executedSql.filter((s) => s.includes('from "catalog_product_prices" as "b"'))
    expect(priceQueries.length).toBeGreaterThanOrEqual(2)
    for (const q of priceQueries) {
      expect(q).not.toContain('om_grouped_join')
      expect(q).toContain('"b"."product_id" in (select "price_product"."id" from "catalog_products" as "price_product"')
      expect(q).toContain('"b"."variant_id" in (select "price_variant"."id" from "catalog_product_variants" as "price_variant"')
      expect(q).toContain('left join "catalog_products" as "price_variant_product" on "price_variant_product"."id" = "price_variant"."product_id"')
      expect(q).toContain('not exists (select 1 as "one" from "catalog_products" as "price_product"')
      expect(q).toContain('"price_product"."id" = "b"."product_id"')
    }
  })
})
