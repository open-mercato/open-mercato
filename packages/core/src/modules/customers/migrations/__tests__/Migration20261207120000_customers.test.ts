import { describe, expect, test } from '@jest/globals'
import { Migration20261207120000_customers } from '../Migration20261207120000_customers'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(Migration20261207120000_customers.prototype) as Migration20261207120000_customers
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  migration[direction]()
  return statements
}

describe('Migration20261207120000_customers', () => {
  test('runs outside a transaction for concurrent index operations', () => {
    expect(Migration20261207120000_customers.prototype.isTransactional()).toBe(false)
  })

  test('adds the nullable column, drops any invalid index and builds the scoped partial index', () => {
    expect(collectSql('up')).toEqual([
      'alter table "customer_deals" add column if not exists "deal_type" text null;',
      'drop index concurrently if exists "customer_deals_type_idx";',
      'create index concurrently "customer_deals_type_idx" on "customer_deals" ("tenant_id", "organization_id", "deal_type", "id") where "deleted_at" is null;',
    ])
  })

  test('down drops only the index so classified deals survive rollback', () => {
    expect(collectSql('down')).toEqual(['drop index concurrently if exists "customer_deals_type_idx";'])
  })
})
