import { Migration } from '@mikro-orm/migrations'

export const PROGRESS_RETENTION_INDEXES = [
  {
    name: 'progress_jobs_terminal_finished_at_idx',
    createSql:
      'create index concurrently "progress_jobs_terminal_finished_at_idx" on "progress_jobs" ("finished_at") where "status" in (\'completed\', \'failed\', \'cancelled\') and "finished_at" is not null;',
  },
] as const

// Operational retention prunes terminal progress jobs (`completed`, `failed`,
// `cancelled`) installation-wide by finished_at once no child rows remain, while
// preserving active pending/running jobs. Built CONCURRENTLY so live progress
// heartbeats and status transitions are not blocked (isTransactional() => false);
// drop first so retrying a failed concurrent build clears any INVALID index stub
// left by PostgreSQL.
export class Migration20261214233000_progress_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of PROGRESS_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...PROGRESS_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
