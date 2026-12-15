import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, jest, test } from '@jest/globals'
import {
  Migration20261214232000_push_notifications_retention_indexes,
  PUSH_NOTIFICATIONS_RETENTION_INDEXES,
} from '../Migration20261214232000_push_notifications_retention_indexes'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261214232000_push_notifications_retention_indexes.prototype,
  ) as Migration20261214232000_push_notifications_retention_indexes
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261214232000_push_notifications_retention_indexes', () => {
  test('is non-transactional so CREATE INDEX CONCURRENTLY can execute', () => {
    const migration = Object.create(
      Migration20261214232000_push_notifications_retention_indexes.prototype,
    ) as Migration20261214232000_push_notifications_retention_indexes
    expect(migration.isTransactional()).toBe(false)
  })

  test('drops any invalid stub concurrently before creating the partial terminal updated_at index', async () => {
    const statements = await collectSql('up')
    expect(statements).toHaveLength(PUSH_NOTIFICATIONS_RETENTION_INDEXES.length * 2)

    PUSH_NOTIFICATIONS_RETENTION_INDEXES.forEach((index, i) => {
      expect(statements[i * 2]).toBe(`drop index concurrently if exists "${index.name}";`)
      expect(statements[i * 2 + 1]).toBe(index.createSql)
      expect(statements[i * 2 + 1]).toContain('create index concurrently')
      expect(statements[i * 2 + 1]).toContain('("updated_at")')
      expect(statements[i * 2 + 1]).toContain("where \"status\" in ('sent', 'failed', 'skipped', 'expired')")
    })
  })

  test('down() drops all retention indexes concurrently in reverse order', async () => {
    const statements = await collectSql('down')
    expect(statements).toEqual(
      [...PUSH_NOTIFICATIONS_RETENTION_INDEXES]
        .reverse()
        .map((index) => `drop index concurrently if exists "${index.name}";`),
    )
  })

  test('matches the module MikroORM snapshot index entries', () => {
    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{ indexes?: Array<{ keyName: string; expression?: string }> }>
    }
    const indexByName = new Map(
      snapshot.tables.flatMap((table) =>
        (table.indexes ?? []).map((index) => [index.keyName, index] as const),
      ),
    )
    for (const index of PUSH_NOTIFICATIONS_RETENTION_INDEXES) {
      const entry = indexByName.get(index.name)
      expect(entry).toBeDefined()
      expect(entry?.expression).toContain(`"${index.name}"`)
      expect(entry?.expression).toContain('("updated_at")')
      expect(entry?.expression).toContain("where \"status\" in ('sent', 'failed', 'skipped', 'expired')")
    }
  })
})
