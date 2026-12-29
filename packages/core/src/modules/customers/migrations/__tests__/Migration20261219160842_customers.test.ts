import { describe, expect, jest, test } from '@jest/globals'
import { Migration20261219160842_customers } from '../Migration20261219160842_customers'

const INDEXES = ['customer_interactions_deal_last_contact_idx', 'customer_interactions_entity_last_contact_idx']

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(Migration20261219160842_customers.prototype) as Migration20261219160842_customers
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  migration[direction]()
  return statements
}

describe('Migration20261219160842_customers', () => {
  test('is not transactional, because CREATE INDEX CONCURRENTLY cannot run in a transaction', () => {
    const migration = Object.create(Migration20261219160842_customers.prototype) as Migration20261219160842_customers
    expect(migration.isTransactional()).toBe(false)
  })

  test('up() builds every index concurrently and drops a leftover INVALID stub first', () => {
    const statements = collectSql('up')
    for (const name of INDEXES) {
      const dropAt = statements.indexOf(`drop index concurrently if exists "${name}";`)
      const createAt = statements.findIndex((sql) => sql.startsWith(`create index concurrently "${name}" on `))
      expect(dropAt).toBeGreaterThanOrEqual(0)
      expect(createAt).toBeGreaterThan(dropAt)
    }
    expect(statements).toHaveLength(INDEXES.length * 2)
    expect(statements.every((sql) => sql.includes('concurrently'))).toBe(true)
  })

  test('up() indexes exactly the columns and predicates the latest-contact probes filter on', () => {
    const statements = collectSql('up')
    expect(statements).toContain(
      `create index concurrently "customer_interactions_deal_last_contact_idx" on "customer_interactions" ("tenant_id", "organization_id", "deal_id", "occurred_at" desc) where "deleted_at" is null and "occurred_at" is not null and "status" in ('done', 'completed') and "interaction_type" in ('call', 'email', 'meeting') and "deal_id" is not null;`,
    )
    expect(statements).toContain(
      `create index concurrently "customer_interactions_entity_last_contact_idx" on "customer_interactions" ("tenant_id", "organization_id", "entity_id", "occurred_at" desc) where "deleted_at" is null and "occurred_at" is not null and "status" in ('done', 'completed') and "interaction_type" in ('call', 'email', 'meeting');`,
    )
  })

  test('down() drops both indexes concurrently', () => {
    const statements = collectSql('down')
    expect(statements).toHaveLength(INDEXES.length)
    for (const name of INDEXES) {
      expect(statements).toContain(`drop index concurrently if exists "${name}";`)
    }
  })
})
