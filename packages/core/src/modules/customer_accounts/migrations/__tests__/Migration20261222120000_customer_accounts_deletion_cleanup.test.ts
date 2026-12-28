/** @jest-environment node */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Migration20261222120000_customer_accounts_deletion_cleanup } from '../Migration20261222120000_customer_accounts_deletion_cleanup'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261222120000_customer_accounts_deletion_cleanup.prototype,
  ) as Migration20261222120000_customer_accounts_deletion_cleanup
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261222120000_customer_accounts_deletion_cleanup', () => {
  it('adds nullable deletion cleanup columns and partial index in up() and reverses them in down()', async () => {
    const up = await collectSql('up')
    expect(up).toHaveLength(2)
    expect(up[0]).toContain('alter table "customer_users" add column if not exists "deletion_cleanup_pending_at"')
    expect(up[0]).toContain('"deletion_cleanup_deleted_by"')
    expect(up[0]).toContain('"deletion_cleanup_next_attempt_at"')
    expect(up[0]).toContain('"deletion_cleanup_attempts"')
    expect(up[1]).toContain('create index if not exists "customer_users_deletion_cleanup_pending_idx"')

    const down = await collectSql('down')
    expect(down).toHaveLength(2)
    expect(down[0]).toContain('drop index if exists "customer_users_deletion_cleanup_pending_idx"')
    expect(down[1]).toContain('drop column if exists "deletion_cleanup_pending_at"')
  })

  it('matches the module MikroORM snapshot columns and index entries', () => {
    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{ name: string; columns: Record<string, unknown>; indexes?: Array<{ keyName: string }> }>
    }
    const table = snapshot.tables.find((entry) => entry.name === 'customer_users')
    expect(table).toBeDefined()
    for (const column of [
      'deletion_cleanup_pending_at',
      'deletion_cleanup_deleted_by',
      'deletion_cleanup_next_attempt_at',
      'deletion_cleanup_attempts',
    ]) {
      expect(table?.columns).toHaveProperty(column)
    }
    expect(table?.indexes?.some((idx) => idx.keyName === 'customer_users_deletion_cleanup_pending_idx')).toBe(true)
  })
})
