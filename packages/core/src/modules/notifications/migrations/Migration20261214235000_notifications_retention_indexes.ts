import { Migration } from '@mikro-orm/migrations'

export const NOTIFICATIONS_RETENTION_INDEXES = [
  {
    name: 'notifications_resolved_created_at_idx',
    createSql:
      'create index concurrently "notifications_resolved_created_at_idx" on "notifications" ("created_at") where "status" in (\'read\', \'actioned\', \'dismissed\');',
  },
] as const

// Operational retention prunes resolved notifications (`read`, `actioned`, `dismissed`)
// installation-wide by `created_at`, plus any notification whose `expires_at` is past
// the retention window (`notifications_expires_idx` already indexes `expires_at`).
// Existing `notifications_recipient_status_idx` leads with `recipient_user_id`, so add a
// partial age-leading index on `created_at` for resolved statuses concurrently without
// blocking live notification writes (`isTransactional() => false`). Drop first so retrying
// a failed concurrent build removes any INVALID index stub left by PostgreSQL.
export class Migration20261214235000_notifications_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    for (const index of NOTIFICATIONS_RETENTION_INDEXES) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
      this.addSql(index.createSql)
    }
  }

  override down(): void {
    for (const index of [...NOTIFICATIONS_RETENTION_INDEXES].reverse()) {
      this.addSql(`drop index concurrently if exists "${index.name}";`)
    }
  }
}
