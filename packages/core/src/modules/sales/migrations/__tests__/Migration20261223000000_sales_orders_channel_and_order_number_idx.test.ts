import { describe, expect, jest, test } from '@jest/globals'
import {
  Migration20261223000000_sales_orders_channel_and_order_number_idx,
  SALES_ORDERS_CHANNEL_SCOPE_INDEX,
  SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX,
} from '../Migration20261223000000_sales_orders_channel_and_order_number_idx'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261223000000_sales_orders_channel_and_order_number_idx.prototype,
  ) as Migration20261223000000_sales_orders_channel_and_order_number_idx
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  await migration[direction]()
  return statements
}

const normalize = (sql: string): string => sql.replace(/\s+/g, ' ').trim()

describe('Migration20261223000000_sales_orders_channel_and_order_number_idx', () => {
  test('opts out of transactions so CONCURRENTLY index DDL can execute in PostgreSQL', () => {
    const migration = Object.create(
      Migration20261223000000_sales_orders_channel_and_order_number_idx.prototype,
    ) as Migration20261223000000_sales_orders_channel_and_order_number_idx
    expect(migration.isTransactional()).toBe(false)
  })

  test('up() ensures pg_trgm with an actionable privilege/allowlist guard before creating indexes', async () => {
    const statements = (await collectSql('up')).map(normalize)

    expect(statements).toHaveLength(5)
    expect(statements[0]).toContain(`if not exists (select 1 from pg_extension where extname = 'pg_trgm') then`)
    expect(statements[0]).toContain(`create extension if not exists "pg_trgm" schema public`)
    expect(statements[0]).toContain(`exception when insufficient_privilege or feature_not_supported then`)
    expect(statements[0]).toContain(`CREATE EXTENSION IF NOT EXISTS "pg_trgm" SCHEMA public`)
  })

  test('up() drops any stale invalid stubs before creating both partial sales_orders indexes concurrently', async () => {
    const statements = await collectSql('up')

    expect(statements.slice(1)).toEqual([
      `drop index concurrently if exists "${SALES_ORDERS_CHANNEL_SCOPE_INDEX}";`,
      `create index concurrently "${SALES_ORDERS_CHANNEL_SCOPE_INDEX}" on "sales_orders" ("organization_id", "tenant_id", "channel_id") where "channel_id" is not null and "deleted_at" is null;`,
      `drop index concurrently if exists "${SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX}";`,
      `create index concurrently "${SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX}" on "sales_orders" using gin ("order_number" gin_trgm_ops) where "deleted_at" is null;`,
    ])
  })

  test('down() drops both indexes concurrently and leaves pg_trgm intact', async () => {
    const statements = await collectSql('down')

    expect(statements).toEqual([
      `drop index concurrently if exists "${SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX}";`,
      `drop index concurrently if exists "${SALES_ORDERS_CHANNEL_SCOPE_INDEX}";`,
    ])
    expect(statements.join('\n').toLowerCase()).not.toContain('drop extension')
  })
})
