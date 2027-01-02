import { Migration } from '@mikro-orm/migrations'

// Raw storage routes look up which keys belong to attachments with `lower(storage_path) in (…)`.
// Without an expression index that lookup scans every row of the tenant.
//
// Built CONCURRENTLY because attachments takes a write on every upload. CREATE INDEX
// CONCURRENTLY cannot run inside a transaction, hence isTransactional() => false. Drop first so
// retrying a failed concurrent build removes PostgreSQL's INVALID index stub instead of an
// `if not exists` accepting it. Same shape as Migration20261108120100_attachments.
export class Migration20270102120000_attachments extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void | Promise<void> {
    this.addSql(`drop index concurrently if exists "attachments_storage_path_lower_idx";`)
    this.addSql(
      `create index concurrently "attachments_storage_path_lower_idx" on "attachments" (lower("storage_path"));`,
    )
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index concurrently if exists "attachments_storage_path_lower_idx";`)
  }
}
