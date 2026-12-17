import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import { Attachment } from '../../data/entities'
import {
  ATTACHMENTS_RETENTION_INDEXES,
  Migration20261215000000_attachments_retention_indexes,
} from '../Migration20261215000000_attachments_retention_indexes'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261215000000_attachments_retention_indexes.prototype,
  ) as Migration20261215000000_attachments_retention_indexes
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  migration[direction]()
  return statements
}

describe('Migration20261215000000_attachments_retention_indexes', () => {
  it('is non-transactional so CREATE INDEX CONCURRENTLY can execute', () => {
    const migration = Object.create(
      Migration20261215000000_attachments_retention_indexes.prototype,
    ) as Migration20261215000000_attachments_retention_indexes
    expect(migration.isTransactional()).toBe(false)
  })

  it('drops any invalid stub concurrently before creating the partial ai-chat-draft index', () => {
    const statements = collectSql('up')
    expect(statements).toHaveLength(ATTACHMENTS_RETENTION_INDEXES.length * 2)

    ATTACHMENTS_RETENTION_INDEXES.forEach((index, i) => {
      expect(statements[i * 2]).toBe(`drop index concurrently if exists "${index.name}";`)
      expect(statements[i * 2 + 1]).toBe(index.createSql)
      expect(statements[i * 2 + 1]).toContain('create index concurrently')
      expect(statements[i * 2 + 1]).toContain('"attachments" ("created_at", "id")')
      expect(statements[i * 2 + 1]).toContain(`where "entity_id" = 'ai-chat-draft'`)
    })
  })

  it('down() drops retention indexes concurrently in reverse order', () => {
    const statements = collectSql('down')
    expect(statements).toEqual(
      [...ATTACHMENTS_RETENTION_INDEXES]
        .reverse()
        .map((index) => `drop index concurrently if exists "${index.name}";`),
    )
  })

  it('matches both MikroORM entity metadata and the module snapshot index entries', () => {
    const metadataEntries = Object.values(MetadataStorage.getMetadata())
    const attachmentMeta = metadataEntries.find((m) => m.className === Attachment.name)
    const entityIndexes = new Map(
      (attachmentMeta?.indexes ?? []).map((idx) => [idx.name, idx] as const),
    )

    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{
        name: string
        indexes?: Array<{
          keyName: string
          columnNames?: string[]
          composite?: boolean
          expression?: string
        }>
      }>
    }
    const attachmentsTable = snapshot.tables.find((table) => table.name === 'attachments')
    const snapshotIndexByName = new Map(
      (attachmentsTable?.indexes ?? []).map((idx) => [idx.keyName, idx] as const),
    )

    for (const index of ATTACHMENTS_RETENTION_INDEXES) {
      const entityEntry = entityIndexes.get(index.name)
      expect(entityEntry).toBeDefined()
      const snapshotEntry = snapshotIndexByName.get(index.name)
      expect(snapshotEntry).toBeDefined()
      expect(snapshotEntry?.expression).toBe(entityEntry?.expression)
      expect(snapshotEntry?.expression).toContain('"attachments" ("created_at", "id")')
      expect(snapshotEntry?.expression).toContain(`where "entity_id" = 'ai-chat-draft'`)
    }
  })
})
