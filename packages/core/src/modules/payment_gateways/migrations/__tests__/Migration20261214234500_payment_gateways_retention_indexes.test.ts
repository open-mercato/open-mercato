import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import { GatewayTransaction } from '../../data/entities'
import {
  Migration20261214234500_payment_gateways_retention_indexes,
  PAYMENT_GATEWAYS_RETENTION_INDEXES,
} from '../Migration20261214234500_payment_gateways_retention_indexes'

function collectSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261214234500_payment_gateways_retention_indexes.prototype,
  ) as Migration20261214234500_payment_gateways_retention_indexes
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })
  migration[direction]()
  return statements
}

describe('Migration20261214234500_payment_gateways_retention_indexes', () => {
  it('is non-transactional so CREATE INDEX CONCURRENTLY can execute', () => {
    const migration = Object.create(
      Migration20261214234500_payment_gateways_retention_indexes.prototype,
    ) as Migration20261214234500_payment_gateways_retention_indexes
    expect(migration.isTransactional()).toBe(false)
  })

  it('drops any invalid stub concurrently before creating the partial age-leading index', () => {
    const statements = collectSql('up')
    expect(statements).toHaveLength(PAYMENT_GATEWAYS_RETENTION_INDEXES.length * 2)

    PAYMENT_GATEWAYS_RETENTION_INDEXES.forEach((index, i) => {
      expect(statements[i * 2]).toBe(`drop index concurrently if exists "${index.name}";`)
      expect(statements[i * 2 + 1]).toBe(index.createSql)
      expect(statements[i * 2 + 1]).toContain('create index concurrently')
      expect(statements[i * 2 + 1]).toContain('("updated_at") where "unified_status" in (\'failed\', \'cancelled\', \'expired\')')
      expect(statements[i * 2 + 1]).toContain('"gateway_metadata" is not null or "client_secret" is not null or "redirect_url" is not null')
    })
  })

  it('down() drops the retention index concurrently', () => {
    const statements = collectSql('down')
    expect(statements).toEqual(
      [...PAYMENT_GATEWAYS_RETENTION_INDEXES]
        .reverse()
        .map((index) => `drop index concurrently if exists "${index.name}";`),
    )
  })

  it('matches both MikroORM entity metadata and the module snapshot index entries', () => {
    const metadataEntries = Object.values(MetadataStorage.getMetadata())
    const transactionMeta = metadataEntries.find((m) => m.className === GatewayTransaction.name)
    const entityIndexNames = new Set((transactionMeta?.indexes ?? []).map((idx) => idx.name))

    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{ name: string; indexes?: Array<{ keyName: string; expression?: string }> }>
    }
    const transactionsTable = snapshot.tables.find((table) => table.name === 'gateway_transactions')
    const snapshotIndexByName = new Map(
      (transactionsTable?.indexes ?? []).map((idx) => [idx.keyName, idx] as const),
    )

    for (const index of PAYMENT_GATEWAYS_RETENTION_INDEXES) {
      expect(entityIndexNames.has(index.name)).toBe(true)
      const snapshotEntry = snapshotIndexByName.get(index.name)
      expect(snapshotEntry).toBeDefined()
      expect(snapshotEntry?.expression).toBe(
        index.createSql.replace('create index concurrently ', 'create index ').replace(/;$/, ''),
      )
    }
  })
})
