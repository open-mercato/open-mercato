import { Migration } from '@mikro-orm/migrations'

export const DATA_SYNC_RETENTION_INDEXES = [
  {
    name: 'sync_runs_terminal_updated_at_idx',
    createSql:
      'create index concurrently "sync_runs_terminal_updated_at_idx" on "sync_runs" ("updated_at") where "status" in (\'completed\', \'failed\', \'cancelled\');',
  },
] as const

// Operational retention prunes terminal sync_runs (`completed`, `failed`, `cancelled`,
// including soft-deleted rows) installation-wide by updated_at while preserving active
// `pending`, `running`, and `paused` runs. Built CONCURRENTLY so live sync writes are not
// blocked (isTransactional() => false); drop first so retrying a failed concurrent build
// removes any INVALID index stub left by PostgreSQL.
export class Migration20261214233000_data_sync_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of DATA_SYNC_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...DATA_SYNC_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
