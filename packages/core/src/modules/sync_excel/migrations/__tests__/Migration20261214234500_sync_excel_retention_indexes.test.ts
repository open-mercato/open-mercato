/** @jest-environment node */

import {
  Migration20261214234500_sync_excel_retention_indexes,
  SYNC_EXCEL_RETENTION_INDEXES,
} from '../Migration20261214234500_sync_excel_retention_indexes'

function collectMigrationSql(direction: 'up' | 'down'): string[] {
  const instance = Object.create(
    Migration20261214234500_sync_excel_retention_indexes.prototype,
  ) as {
    up: () => void
    down: () => void
  }
  const statements: string[] = []
  Object.defineProperty(instance, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  instance[direction]()
  return statements
}

describe('Migration20261214234500_sync_excel_retention_indexes', () => {
  it('runs non-transactionally for CONCURRENTLY index builds', () => {
    const instance = Object.create(
      Migration20261214234500_sync_excel_retention_indexes.prototype,
    ) as Migration20261214234500_sync_excel_retention_indexes
    expect(instance.isTransactional()).toBe(false)
  })

  it('drops any invalid stub concurrently before creating the partial retention index', () => {
    const upSql = collectMigrationSql('up')
    expect(upSql).toEqual([
      `drop index concurrently if exists "${SYNC_EXCEL_RETENTION_INDEXES[0].name}";`,
      SYNC_EXCEL_RETENTION_INDEXES[0].createSql,
    ])
    expect(upSql[1]).toContain('create index concurrently')
    expect(upSql[1]).toContain('"sync_excel_uploads" ("created_at", "id")')
    expect(upSql[1]).toContain("where \"status\" in ('uploaded', 'previewed', 'completed', 'failed')")
  })

  it('drops the retention index concurrently on down()', () => {
    expect(collectMigrationSql('down')).toEqual([
      `drop index concurrently if exists "${SYNC_EXCEL_RETENTION_INDEXES[0].name}";`,
    ])
  })
})
