import { Migration } from '@mikro-orm/migrations'

// Operational retention prunes expired or revoked sessions and used, expired, or
// soft-deleted password resets installation-wide by their age columns. Neither table
// had an index leading with its age columns, so add them concurrently without blocking
// authentication writes. Drop first so retrying a failed concurrent build clears any
// INVALID index stub left by PostgreSQL.
export class Migration20261214223000_auth_retention_indexes extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    this.addSql('drop index concurrently if exists "sessions_expires_at_idx";')
    this.addSql('create index concurrently "sessions_expires_at_idx" on "sessions" ("expires_at");')
    this.addSql('drop index concurrently if exists "sessions_deleted_at_idx";')
    this.addSql(
      'create index concurrently "sessions_deleted_at_idx" on "sessions" ("deleted_at") where "deleted_at" is not null;',
    )

    this.addSql('drop index concurrently if exists "password_resets_expires_at_idx";')
    this.addSql('create index concurrently "password_resets_expires_at_idx" on "password_resets" ("expires_at");')
    this.addSql('drop index concurrently if exists "password_resets_used_at_idx";')
    this.addSql(
      'create index concurrently "password_resets_used_at_idx" on "password_resets" ("used_at") where "used_at" is not null;',
    )
    this.addSql('drop index concurrently if exists "password_resets_deleted_at_idx";')
    this.addSql(
      'create index concurrently "password_resets_deleted_at_idx" on "password_resets" ("deleted_at") where "deleted_at" is not null;',
    )
  }

  override down(): void {
    this.addSql('drop index concurrently if exists "password_resets_deleted_at_idx";')
    this.addSql('drop index concurrently if exists "password_resets_used_at_idx";')
    this.addSql('drop index concurrently if exists "password_resets_expires_at_idx";')
    this.addSql('drop index concurrently if exists "sessions_deleted_at_idx";')
    this.addSql('drop index concurrently if exists "sessions_expires_at_idx";')
  }
}
