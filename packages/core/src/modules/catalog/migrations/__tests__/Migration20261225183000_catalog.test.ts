import { describe, expect, jest, test } from '@jest/globals'
import { Migration20261225183000_catalog } from '../Migration20261225183000_catalog'

const NEW_INDEXES = [
  {
    name: 'catalog_products_scope_title_idx',
    table: 'catalog_products',
    createSql:
      'create index concurrently "catalog_products_scope_title_idx" on "catalog_products" ("tenant_id", "organization_id", "title", "id") where "deleted_at" is null;',
  },
  {
    name: 'catalog_products_scope_sku_idx',
    table: 'catalog_products',
    createSql:
      'create index concurrently "catalog_products_scope_sku_idx" on "catalog_products" ("tenant_id", "organization_id", "sku", "id") where "deleted_at" is null;',
  },
  {
    name: 'catalog_products_scope_updated_at_idx',
    table: 'catalog_products',
    createSql:
      'create index concurrently "catalog_products_scope_updated_at_idx" on "catalog_products" ("tenant_id", "organization_id", "updated_at" desc, "id") where "deleted_at" is null;',
  },
  {
    name: 'catalog_product_variant_prices_scope_filter_sort_idx',
    table: 'catalog_product_variant_prices',
    createSql:
      'create index concurrently "catalog_product_variant_prices_scope_filter_sort_idx" on "catalog_product_variant_prices" ("tenant_id", "organization_id", "currency_code", "price_kind_id", "updated_at" desc, "id");',
  },
  {
    name: 'catalog_product_variant_prices_scope_updated_at_idx',
    table: 'catalog_product_variant_prices',
    createSql:
      'create index concurrently "catalog_product_variant_prices_scope_updated_at_idx" on "catalog_product_variant_prices" ("tenant_id", "organization_id", "updated_at" desc, "id");',
  },
] as const

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261225183000_catalog.prototype,
  ) as Migration20261225183000_catalog
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261225183000_catalog', () => {
  test('opts out of transactions so CONCURRENTLY index DDL can execute in PostgreSQL', () => {
    const migration = Object.create(
      Migration20261225183000_catalog.prototype,
    ) as Migration20261225183000_catalog
    expect(migration.isTransactional()).toBe(false)
  })

  test('up() drops any stale invalid stub before creating each of the 5 indexes concurrently', async () => {
    const statements = await collectSql('up')

    expect(statements).toEqual(
      NEW_INDEXES.flatMap(({ name, createSql }) => [
        `drop index concurrently if exists "${name}";`,
        createSql,
      ]),
    )
    expect(statements).toHaveLength(NEW_INDEXES.length * 2)
    expect(statements.every((sql) => sql.includes('concurrently'))).toBe(true)
  })

  test('up() does not alter, rename, or drop any existing catalog index', async () => {
    const statements = await collectSql('up')
    const allowedNames = new Set<string>(NEW_INDEXES.map(({ name }) => name))

    for (const sql of statements) {
      expect(sql).not.toMatch(/\balter\s+(table|index)\b/i)
      const match = sql.match(/^(?:drop|create)\s+index\s+concurrently\s+(?:if exists\s+)?"([^"]+)"/)
      expect(match).not.toBeNull()
      expect(allowedNames.has(match![1]!)).toBe(true)
    }
  })

  test('up() never references deleted_at on catalog_product_variant_prices indexes', async () => {
    const statements = await collectSql('up')
    const priceStatements = statements.filter((sql) => sql.includes('catalog_product_variant_prices'))

    expect(priceStatements).toHaveLength(4)
    for (const sql of priceStatements) {
      expect(sql).not.toContain('deleted_at')
    }
  })

  test('down() drops only the 5 newly created indexes concurrently and idempotently in reverse order', async () => {
    const statements = await collectSql('down')

    expect(statements).toEqual(
      [...NEW_INDEXES]
        .reverse()
        .map(({ name }) => `drop index concurrently if exists "${name}";`),
    )
    expect(statements).toHaveLength(NEW_INDEXES.length)
  })
})
