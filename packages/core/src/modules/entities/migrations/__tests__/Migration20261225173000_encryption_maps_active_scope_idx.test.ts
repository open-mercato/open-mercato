import { describe, expect, jest, test } from '@jest/globals'
import {
  ENCRYPTION_MAPS_ACTIVE_SCOPE_INDEX,
  Migration20261225173000_encryption_maps_active_scope_idx,
} from '../Migration20261225173000_encryption_maps_active_scope_idx'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261225173000_encryption_maps_active_scope_idx.prototype,
  ) as Migration20261225173000_encryption_maps_active_scope_idx
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql.replace(/\s+/g, ' ').trim())),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261225173000_encryption_maps_active_scope_idx', () => {
  test('up creates only the additive partial scope index without touching existing indexes', async () => {
    const statements = await collectSql('up')

    expect(statements).toEqual([
      `create index if not exists "${ENCRYPTION_MAPS_ACTIVE_SCOPE_INDEX}" on "encryption_maps" ("tenant_id", "organization_id", "created_at", "id") where is_active = true and deleted_at is null;`,
    ])
    expect(statements[0]).not.toContain('encryption_maps_entity_scope_idx')
    expect(statements[0]).not.toContain('encryption_maps_entity_scope_live_unique')
  })

  test('down drops only the additive partial scope index idempotently', async () => {
    await expect(collectSql('down')).resolves.toEqual([
      `drop index if exists "${ENCRYPTION_MAPS_ACTIVE_SCOPE_INDEX}";`,
    ])
  })
})
