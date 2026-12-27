import { Migration } from '@mikro-orm/migrations'

// Operational retention prunes expired message_access_tokens installation-wide by expires_at.
// Existing indexes lead with token or message_id, so add an expires_at index concurrently
// without blocking token lookups or writes. Drop first so retrying a failed concurrent build
// clears any INVALID index stub left by PostgreSQL.
export class Migration20261214223100_messages_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    this.addSql('drop index concurrently if exists "message_access_tokens_expires_at_idx";')
    this.addSql(
      'create index concurrently "message_access_tokens_expires_at_idx" on "message_access_tokens" ("expires_at");',
    )
  }

  override down(): void {
    this.addSql('drop index concurrently if exists "message_access_tokens_expires_at_idx";')
  }
}
