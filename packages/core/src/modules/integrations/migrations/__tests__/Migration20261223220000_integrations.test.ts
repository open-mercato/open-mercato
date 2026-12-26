import { describe, expect, jest, test } from '@jest/globals'
import { Migration20261223220000_integrations } from '../Migration20261223220000_integrations'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261223220000_integrations.prototype,
  ) as Migration20261223220000_integrations
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261223220000_integrations', () => {
  test('opts out of transactions so CONCURRENTLY index DDL can execute in PostgreSQL', () => {
    const migration = Object.create(
      Migration20261223220000_integrations.prototype,
    ) as Migration20261223220000_integrations
    expect(migration.isTransactional()).toBe(false)
  })

  test('up() drops any stale invalid index stub and creates the org/tenant index concurrently', async () => {
    const statements = await collectSql('up')

    expect(statements).toEqual([
      'drop index concurrently if exists "sync_external_id_mappings_org_tenant_idx";',
      'create index concurrently "sync_external_id_mappings_org_tenant_idx" on "sync_external_id_mappings" ("organization_id", "tenant_id");',
    ])
  })

  test('down() drops the org/tenant index concurrently and idempotently', async () => {
    const statements = await collectSql('down')

    expect(statements).toEqual([
      'drop index concurrently if exists "sync_external_id_mappings_org_tenant_idx";',
    ])
  })
})
