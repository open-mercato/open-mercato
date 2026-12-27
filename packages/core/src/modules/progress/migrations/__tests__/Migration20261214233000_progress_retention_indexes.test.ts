import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import { ProgressJob } from '../../data/entities'
import {
  Migration20261214233000_progress_retention_indexes,
  PROGRESS_RETENTION_INDEXES,
} from '../Migration20261214233000_progress_retention_indexes'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261214233000_progress_retention_indexes.prototype,
  ) as Migration20261214233000_progress_retention_indexes
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  migration[direction]()
  return statements
}

describe('Migration20261214233000_progress_retention_indexes', () => {
  it('is non-transactional so CREATE INDEX CONCURRENTLY can execute', () => {
    const migration = Object.create(
      Migration20261214233000_progress_retention_indexes.prototype,
    ) as Migration20261214233000_progress_retention_indexes
    expect(migration.isTransactional()).toBe(false)
  })

  it('drops any invalid stub concurrently before creating each partial age-leading index', () => {
    const statements = collectSql('up')
    expect(statements).toHaveLength(PROGRESS_RETENTION_INDEXES.length * 2)

    PROGRESS_RETENTION_INDEXES.forEach((index, i) => {
      expect(statements[i * 2]).toBe(`drop index concurrently if exists "${index.name}";`)
      expect(statements[i * 2 + 1]).toBe(index.createSql)
      expect(statements[i * 2 + 1]).toContain('create index concurrently')
      expect(statements[i * 2 + 1]).toContain(
        '("finished_at") where "status" in (\'completed\', \'failed\', \'cancelled\') and "finished_at" is not null',
      )
    })
  })

  it('down() drops all retention indexes concurrently in reverse order', () => {
    const statements = collectSql('down')
    expect(statements).toEqual(
      [...PROGRESS_RETENTION_INDEXES]
        .reverse()
        .map((index) => `drop index concurrently if exists "${index.name}";`),
    )
  })

  it('matches both MikroORM entity metadata and the module snapshot index entries', () => {
    const metadataEntries = Object.values(MetadataStorage.getMetadata())
    const jobMeta = metadataEntries.find((m) => m.className === ProgressJob.name)
    const entityIndexNames = new Set((jobMeta?.indexes ?? []).map((idx) => idx.name))

    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{ indexes?: Array<{ keyName: string; expression?: string }> }>
    }
    const snapshotIndexByName = new Map(
      snapshot.tables.flatMap((table) => (table.indexes ?? []).map((idx) => [idx.keyName, idx] as const)),
    )

    for (const index of PROGRESS_RETENTION_INDEXES) {
      expect(entityIndexNames.has(index.name)).toBe(true)
      const snapshotEntry = snapshotIndexByName.get(index.name)
      expect(snapshotEntry).toBeDefined()
      expect(snapshotEntry?.expression).toBe(
        index.createSql.replace('create index concurrently ', 'create index ').replace(/;$/, ''),
      )
    }
  })
})
