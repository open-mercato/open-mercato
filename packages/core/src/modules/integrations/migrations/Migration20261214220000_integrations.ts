import { Migration } from '@mikro-orm/migrations'

// Operational retention prunes integration_logs installation-wide by created_at.
// Existing indexes lead with integration_id or level, so add a created_at index
// concurrently without blocking writes. Drop first so retrying a failed
// concurrent build clears any INVALID index stub left by PostgreSQL.
export class Migration20261214220000_integrations extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    this.addSql('drop index concurrently if exists "integration_logs_created_at_idx";')
    this.addSql('create index concurrently "integration_logs_created_at_idx" on "integration_logs" ("created_at");')
  }

  override down(): void {
    this.addSql('drop index concurrently if exists "integration_logs_created_at_idx";')
  }
}
