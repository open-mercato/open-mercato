import { Migration } from '@mikro-orm/migrations'

export const SYNC_EXCEL_RETENTION_INDEXES = [
  {
    name: 'sync_excel_uploads_retention_created_at_idx',
    createSql:
      'create index concurrently "sync_excel_uploads_retention_created_at_idx" on "sync_excel_uploads" ("created_at", "id") where "status" in (\'uploaded\', \'previewed\', \'completed\', \'failed\');',
  },
] as const

// Operational retention prunes non-importing sync_excel_uploads rows installation-wide
// by created_at while preserving active importing rows. Build the partial index
// concurrently so live uploads/imports are not blocked (isTransactional() => false);
// drop first so retrying a failed concurrent build clears any INVALID index stub.
export class Migration20261214234500_sync_excel_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of SYNC_EXCEL_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...SYNC_EXCEL_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
