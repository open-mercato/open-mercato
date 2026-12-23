import { describe, expect, jest, test } from '@jest/globals'
import { Migration20261221200000_catalog } from '../Migration20261221200000_catalog'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261221200000_catalog.prototype,
  ) as Migration20261221200000_catalog
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261221200000_catalog', () => {
  test('opts out of transactions so CONCURRENTLY index DDL can execute in PostgreSQL', () => {
    const migration = Object.create(
      Migration20261221200000_catalog.prototype,
    ) as Migration20261221200000_catalog
    expect(migration.isTransactional()).toBe(false)
  })

  test('up() drops any stale invalid index stub and creates the partial offer_id index concurrently', async () => {
    const statements = await collectSql('up')

    expect(statements).toEqual([
      'drop index concurrently if exists "catalog_product_variant_prices_offer_scope_idx";',
      'create index concurrently "catalog_product_variant_prices_offer_scope_idx" on "catalog_product_variant_prices" ("offer_id", "organization_id", "tenant_id") where "offer_id" is not null;',
    ])
  })

  test('down() drops the partial offer_id index concurrently and idempotently', async () => {
    const statements = await collectSql('down')

    expect(statements).toEqual([
      'drop index concurrently if exists "catalog_product_variant_prices_offer_scope_idx";',
    ])
  })
})
