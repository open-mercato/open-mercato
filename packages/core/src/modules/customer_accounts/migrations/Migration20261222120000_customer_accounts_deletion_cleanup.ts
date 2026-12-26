import { Migration } from '@mikro-orm/migrations';

export class Migration20261222120000_customer_accounts_deletion_cleanup extends Migration {

  override name = 'Migration20261222120000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "customer_users" add column if not exists "deletion_cleanup_pending_at" timestamptz null, add column if not exists "deletion_cleanup_deleted_by" text null, add column if not exists "deletion_cleanup_next_attempt_at" timestamptz null, add column if not exists "deletion_cleanup_attempts" int not null default 0;`);
    this.addSql(`create index if not exists "customer_users_deletion_cleanup_pending_idx" on "customer_users" ("tenant_id", "deletion_cleanup_next_attempt_at") where "deletion_cleanup_pending_at" is not null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "customer_users_deletion_cleanup_pending_idx";`);
    this.addSql(`alter table "customer_users" drop column if exists "deletion_cleanup_pending_at", drop column if exists "deletion_cleanup_deleted_by", drop column if exists "deletion_cleanup_next_attempt_at", drop column if exists "deletion_cleanup_attempts";`);
  }

}
