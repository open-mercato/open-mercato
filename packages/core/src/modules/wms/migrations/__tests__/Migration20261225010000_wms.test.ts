import { describe, expect, jest, test } from '@jest/globals'
import { Migration20261225010000_wms } from '../Migration20261225010000'

const NEW_INDEXES = [
  {
    name: 'wms_inventory_movements_org_performed_at_idx',
    createSql:
      'create index concurrently "wms_inventory_movements_org_performed_at_idx" on "wms_inventory_movements" ("organization_id", "performed_at" desc) where deleted_at is null;',
  },
  {
    name: 'wms_inventory_movements_org_location_from_performed_idx',
    createSql:
      'create index concurrently "wms_inventory_movements_org_location_from_performed_idx" on "wms_inventory_movements" ("organization_id", "location_from_id", "performed_at" desc) where location_from_id is not null and deleted_at is null;',
  },
  {
    name: 'wms_inventory_movements_org_location_to_performed_idx',
    createSql:
      'create index concurrently "wms_inventory_movements_org_location_to_performed_idx" on "wms_inventory_movements" ("organization_id", "location_to_id", "performed_at" desc) where location_to_id is not null and deleted_at is null;',
  },
  {
    name: 'wms_inventory_balances_org_variant_idx',
    createSql:
      'create index concurrently "wms_inventory_balances_org_variant_idx" on "wms_inventory_balances" ("organization_id", "catalog_variant_id") where deleted_at is null;',
  },
  {
    name: 'wms_inventory_lots_org_status_expires_idx',
    createSql:
      'create index concurrently "wms_inventory_lots_org_status_expires_idx" on "wms_inventory_lots" ("organization_id", "status", "expires_at") where deleted_at is null and expires_at is not null;',
  },
  {
    name: 'wms_inventory_reservations_org_status_created_idx',
    createSql:
      'create index concurrently "wms_inventory_reservations_org_status_created_idx" on "wms_inventory_reservations" ("organization_id", "status", "created_at") where deleted_at is null;',
  },
] as const

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261225010000_wms.prototype,
  ) as Migration20261225010000_wms
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261225010000_wms', () => {
  test('opts out of transactions so CONCURRENTLY index DDL can execute in PostgreSQL', () => {
    const migration = Object.create(
      Migration20261225010000_wms.prototype,
    ) as Migration20261225010000_wms
    expect(migration.isTransactional()).toBe(false)
  })

  test('up() drops any stale invalid stub before creating each of the 6 partial composite indexes concurrently', async () => {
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

  test('up() does not alter, rename, or drop any existing WMS index', async () => {
    const statements = await collectSql('up')
    const allowedNames = new Set<string>(NEW_INDEXES.map(({ name }) => name))

    for (const sql of statements) {
      expect(sql).not.toMatch(/\balter\s+(table|index)\b/i)
      const match = sql.match(/^(?:drop|create)\s+index\s+concurrently\s+(?:if exists\s+)?"([^"]+)"/)
      expect(match).not.toBeNull()
      expect(allowedNames.has(match![1]!)).toBe(true)
    }
  })

  test('down() drops only the 6 newly created indexes concurrently and idempotently', async () => {
    const statements = await collectSql('down')

    expect(statements).toEqual(
      [...NEW_INDEXES]
        .reverse()
        .map(({ name }) => `drop index concurrently if exists "${name}";`),
    )
    expect(statements).toHaveLength(NEW_INDEXES.length)
  })
})
