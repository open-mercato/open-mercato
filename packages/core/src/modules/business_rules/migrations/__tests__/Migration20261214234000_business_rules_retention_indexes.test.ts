import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import { RuleExecutionLog } from '../../data/entities'
import {
  BUSINESS_RULES_RETENTION_INDEXES,
  Migration20261214234000_business_rules_retention_indexes,
} from '../Migration20261214234000_business_rules_retention_indexes'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261214234000_business_rules_retention_indexes.prototype,
  ) as Migration20261214234000_business_rules_retention_indexes
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  migration[direction]()
  return statements
}

describe('Migration20261214234000_business_rules_retention_indexes', () => {
  it('is non-transactional so CREATE INDEX CONCURRENTLY can execute', () => {
    const migration = Object.create(
      Migration20261214234000_business_rules_retention_indexes.prototype,
    ) as Migration20261214234000_business_rules_retention_indexes
    expect(migration.isTransactional()).toBe(false)
  })

  it('drops any invalid stub concurrently before creating the executed_at index', () => {
    const statements = collectSql('up')
    expect(statements).toHaveLength(BUSINESS_RULES_RETENTION_INDEXES.length * 2)

    BUSINESS_RULES_RETENTION_INDEXES.forEach((index, i) => {
      expect(statements[i * 2]).toBe(`drop index concurrently if exists "${index.name}";`)
      expect(statements[i * 2 + 1]).toBe(index.createSql)
      expect(statements[i * 2 + 1]).toContain('create index concurrently')
      expect(statements[i * 2 + 1]).toContain('"rule_execution_logs" ("executed_at")')
    })
  })

  it('down() drops retention indexes concurrently in reverse order', () => {
    const statements = collectSql('down')
    expect(statements).toEqual(
      [...BUSINESS_RULES_RETENTION_INDEXES]
        .reverse()
        .map((index) => `drop index concurrently if exists "${index.name}";`),
    )
  })

  it('matches both MikroORM entity metadata and the module snapshot index entries', () => {
    const metadataEntries = Object.values(MetadataStorage.getMetadata())
    const logMeta = metadataEntries.find((m) => m.className === RuleExecutionLog.name)
    const entityIndexNames = new Set((logMeta?.indexes ?? []).map((idx) => idx.name))

    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{
        name: string
        indexes?: Array<{ keyName: string; columnNames?: string[]; composite?: boolean }>
      }>
    }
    const logTable = snapshot.tables.find((table) => table.name === 'rule_execution_logs')
    const snapshotIndexByName = new Map(
      (logTable?.indexes ?? []).map((idx) => [idx.keyName, idx] as const),
    )

    for (const index of BUSINESS_RULES_RETENTION_INDEXES) {
      expect(entityIndexNames.has(index.name)).toBe(true)
      const snapshotEntry = snapshotIndexByName.get(index.name)
      expect(snapshotEntry).toBeDefined()
      expect(snapshotEntry?.columnNames).toEqual(['executed_at'])
      expect(snapshotEntry?.composite).toBe(false)
    }
  })
})
