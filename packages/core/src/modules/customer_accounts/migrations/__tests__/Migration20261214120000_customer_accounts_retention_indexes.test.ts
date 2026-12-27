import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, jest, test } from '@jest/globals'
import {
  CUSTOMER_ACCOUNTS_RETENTION_INDEXES,
  Migration20261214120000_customer_accounts_retention_indexes,
} from '../Migration20261214120000_customer_accounts_retention_indexes'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261214120000_customer_accounts_retention_indexes.prototype,
  ) as Migration20261214120000_customer_accounts_retention_indexes
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261214120000_customer_accounts_retention_indexes', () => {
  test('is non-transactional so CREATE INDEX CONCURRENTLY can execute', () => {
    const migration = Object.create(
      Migration20261214120000_customer_accounts_retention_indexes.prototype,
    ) as Migration20261214120000_customer_accounts_retention_indexes
    expect(migration.isTransactional()).toBe(false)
  })

  test('drops any invalid stub concurrently before creating each retention index', async () => {
    const statements = await collectSql('up')
    expect(statements).toHaveLength(CUSTOMER_ACCOUNTS_RETENTION_INDEXES.length * 2)

    CUSTOMER_ACCOUNTS_RETENTION_INDEXES.forEach((index, i) => {
      expect(statements[i * 2]).toBe(`drop index concurrently if exists "${index.name}";`)
      expect(statements[i * 2 + 1]).toBe(index.createSql)
      expect(statements[i * 2 + 1]).toContain('create index concurrently')
    })
  })

  test('down() drops all retention indexes concurrently in reverse order', async () => {
    const statements = await collectSql('down')
    expect(statements).toEqual(
      [...CUSTOMER_ACCOUNTS_RETENTION_INDEXES]
        .reverse()
        .map((index) => `drop index concurrently if exists "${index.name}";`),
    )
  })

  test('matches the module MikroORM snapshot index entries', () => {
    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{ indexes?: Array<{ keyName: string }> }>
    }
    const indexNames = new Set(
      snapshot.tables.flatMap((table) => (table.indexes ?? []).map((index) => index.keyName)),
    )
    for (const index of CUSTOMER_ACCOUNTS_RETENTION_INDEXES) {
      expect(indexNames.has(index.name)).toBe(true)
    }
  })
})
