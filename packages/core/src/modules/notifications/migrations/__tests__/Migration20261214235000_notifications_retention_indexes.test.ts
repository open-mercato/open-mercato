import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import { Notification } from '../../data/entities'
import {
  Migration20261214235000_notifications_retention_indexes,
  NOTIFICATIONS_RETENTION_INDEXES,
} from '../Migration20261214235000_notifications_retention_indexes'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261214235000_notifications_retention_indexes.prototype,
  ) as Migration20261214235000_notifications_retention_indexes
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  migration[direction]()
  return statements
}

describe('Migration20261214235000_notifications_retention_indexes', () => {
  it('is non-transactional so CREATE INDEX CONCURRENTLY can execute', () => {
    const migration = Object.create(
      Migration20261214235000_notifications_retention_indexes.prototype,
    ) as Migration20261214235000_notifications_retention_indexes
    expect(migration.isTransactional()).toBe(false)
  })

  it('drops any invalid stub concurrently before creating the partial age-leading resolved index', () => {
    const statements = collectSql('up')
    expect(statements).toHaveLength(NOTIFICATIONS_RETENTION_INDEXES.length * 2)

    NOTIFICATIONS_RETENTION_INDEXES.forEach((index, i) => {
      expect(statements[i * 2]).toBe(`drop index concurrently if exists "${index.name}";`)
      expect(statements[i * 2 + 1]).toBe(index.createSql)
      expect(statements[i * 2 + 1]).toContain('create index concurrently')
      expect(statements[i * 2 + 1]).toContain(
        '("created_at") where "status" in (\'read\', \'actioned\', \'dismissed\')',
      )
    })
  })

  it('down() drops retention indexes concurrently in reverse order', () => {
    const statements = collectSql('down')
    expect(statements).toEqual(
      [...NOTIFICATIONS_RETENTION_INDEXES]
        .reverse()
        .map((index) => `drop index concurrently if exists "${index.name}";`),
    )
  })

  it('matches both MikroORM entity metadata and the module snapshot index entries (alongside existing expires_at index)', () => {
    const metadataEntries = Object.values(MetadataStorage.getMetadata())
    const notificationMeta = metadataEntries.find((m) => m.className === Notification.name)
    const entityIndexNames = new Set((notificationMeta?.indexes ?? []).map((idx) => idx.name))

    expect(entityIndexNames.has('notifications_expires_idx')).toBe(true)

    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{ name?: string; indexes?: Array<{ keyName: string; expression?: string }> }>
    }
    const notificationsTable = snapshot.tables.find((table) => table.name === 'notifications')
    const snapshotIndexByName = new Map(
      (notificationsTable?.indexes ?? []).map((idx) => [idx.keyName, idx] as const),
    )

    expect(snapshotIndexByName.has('notifications_expires_idx')).toBe(true)

    for (const index of NOTIFICATIONS_RETENTION_INDEXES) {
      expect(entityIndexNames.has(index.name)).toBe(true)
      const snapshotEntry = snapshotIndexByName.get(index.name)
      expect(snapshotEntry).toBeDefined()
      expect(snapshotEntry?.expression).toBe(
        index.createSql.replace('create index concurrently ', 'create index ').replace(/;$/, ''),
      )
    }
  })
})
