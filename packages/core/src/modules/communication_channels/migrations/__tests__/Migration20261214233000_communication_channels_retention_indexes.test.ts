import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import { ChannelIngestDeadLetter, MessageChannelLink } from '../../data/entities'
import {
  COMMUNICATION_CHANNELS_RETENTION_INDEXES,
  Migration20261214233000_communication_channels_retention_indexes,
} from '../Migration20261214233000_communication_channels_retention_indexes'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261214233000_communication_channels_retention_indexes.prototype,
  ) as Migration20261214233000_communication_channels_retention_indexes
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  migration[direction]()
  return statements
}

describe('Migration20261214233000_communication_channels_retention_indexes', () => {
  it('is non-transactional so CREATE INDEX CONCURRENTLY can execute', () => {
    const migration = Object.create(
      Migration20261214233000_communication_channels_retention_indexes.prototype,
    ) as Migration20261214233000_communication_channels_retention_indexes
    expect(migration.isTransactional()).toBe(false)
  })

  it('drops any invalid stub concurrently before creating each age-leading index', () => {
    const statements = collectSql('up')
    expect(statements).toHaveLength(COMMUNICATION_CHANNELS_RETENTION_INDEXES.length * 2)

    COMMUNICATION_CHANNELS_RETENTION_INDEXES.forEach((index, i) => {
      expect(statements[i * 2]).toBe(`drop index concurrently if exists "${index.name}";`)
      expect(statements[i * 2 + 1]).toBe(index.createSql)
      expect(statements[i * 2 + 1]).toContain('create index concurrently')
      expect(statements[i * 2 + 1]).toContain('("created_at")')
    })
  })

  it('down() drops all retention indexes concurrently in reverse order', () => {
    const statements = collectSql('down')
    expect(statements).toEqual(
      [...COMMUNICATION_CHANNELS_RETENTION_INDEXES]
        .reverse()
        .map((index) => `drop index concurrently if exists "${index.name}";`),
    )
  })

  it('matches both MikroORM entity metadata and the module snapshot index entries', () => {
    const metadataEntries = Object.values(MetadataStorage.getMetadata())
    const deadLetterMeta = metadataEntries.find((m) => m.className === ChannelIngestDeadLetter.name)
    const linkMeta = metadataEntries.find((m) => m.className === MessageChannelLink.name)
    const entityIndexNames = new Set([
      ...(deadLetterMeta?.indexes ?? []).map((idx) => idx.name),
      ...(linkMeta?.indexes ?? []).map((idx) => idx.name),
    ])

    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{
        indexes?: Array<{ keyName: string; columnNames?: string[]; expression?: string }>
      }>
    }
    const snapshotIndexByName = new Map(
      snapshot.tables.flatMap((table) =>
        (table.indexes ?? []).map((idx) => [idx.keyName, idx] as const),
      ),
    )

    for (const index of COMMUNICATION_CHANNELS_RETENTION_INDEXES) {
      expect(entityIndexNames.has(index.name)).toBe(true)
      const snapshotEntry = snapshotIndexByName.get(index.name)
      expect(snapshotEntry).toBeDefined()
      if (index.createSql.includes(' where ')) {
        expect(snapshotEntry?.expression).toBe(
          index.createSql.replace('create index concurrently ', 'create index ').replace(/;$/, ''),
        )
      } else {
        expect(snapshotEntry?.columnNames).toEqual(['created_at'])
      }
    }
  })
})
