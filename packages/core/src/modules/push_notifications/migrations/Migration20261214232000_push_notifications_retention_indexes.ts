import { Migration } from '@mikro-orm/migrations'

export const PUSH_NOTIFICATIONS_RETENTION_INDEXES = [
  {
    name: 'push_notification_deliveries_terminal_updated_at_idx',
    createSql:
      'create index concurrently "push_notification_deliveries_terminal_updated_at_idx" on "push_notification_deliveries" ("updated_at") where "status" in (\'sent\', \'failed\', \'skipped\', \'expired\');',
  },
] as const

// Operational retention prunes terminal push_notification_deliveries rows installation-wide
// by updated_at. Existing indexes lead with tenant_id or notification_id, so add a partial
// index leading with updated_at on terminal statuses concurrently without blocking live push
// writes. Drop first so retrying a failed concurrent build clears any INVALID index stub left
// by PostgreSQL.
export class Migration20261214232000_push_notifications_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of PUSH_NOTIFICATIONS_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...PUSH_NOTIFICATIONS_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
