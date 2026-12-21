import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME,
  INDEXER_ERROR_LOGS_TABLE,
} from '../../lib/retention'
import { Migration20251030150038 } from '../Migration20251030150038'

type SnapshotIndex = {
  keyName: string
  columnNames: string[]
  unique: boolean
  primary: boolean
}

type SnapshotTable = {
  name: string
  indexes: SnapshotIndex[]
}

type SnapshotDocument = {
  tables: SnapshotTable[]
}

describe('query_index retention index coverage', () => {
  it('Migration20251030150038 already creates indexer_error_logs_occurred_idx leading on occurred_at', () => {
    const migration = Object.create(Migration20251030150038.prototype) as Migration20251030150038
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', {
      value: (sql: string) => statements.push(sql),
    })

    migration.up()

    expect(
      statements.some((sql) =>
        sql.includes(`"${INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME}"`)
        && sql.includes(`on "${INDEXER_ERROR_LOGS_TABLE}" ("occurred_at")`),
      ),
    ).toBe(true)
  })

  it('module snapshot tracks indexer_error_logs_occurred_idx leading on occurred_at', () => {
    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as SnapshotDocument
    const table = snapshot.tables.find((entry) => entry.name === INDEXER_ERROR_LOGS_TABLE)

    expect(table).toBeDefined()
    const index = table?.indexes.find((entry) => entry.keyName === INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME)
    expect(index).toMatchObject({
      keyName: INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME,
      columnNames: ['occurred_at'],
      unique: false,
      primary: false,
    })
  })
})
