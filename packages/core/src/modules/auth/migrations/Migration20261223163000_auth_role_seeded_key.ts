import { Migration } from '@mikro-orm/migrations'

export class Migration20261223163000_auth_role_seeded_key extends Migration {
  override up(): void {
    this.addSql('alter table "roles" add column "seeded_key" text null;')
    // Backfill only the three built-in default roles seeded by auth bootstrap (`DEFAULT_ROLE_NAMES`).
    // Never backfill non-built-in module-declared names such as `owner` or `manager`, which may belong
    // to user-created custom roles that must not receive automatic module grants.
    this.addSql(
      `update "roles" set "seeded_key" = "name" where "name" in ('superadmin', 'admin', 'employee') and "deleted_at" is null and "seeded_key" is null;`,
    )
    this.addSql(
      'create unique index "roles_tenant_seeded_key_unique" on "roles" ("tenant_id", "seeded_key") where "seeded_key" is not null and "deleted_at" is null;',
    )
  }

  override down(): void {
    this.addSql('drop index if exists "roles_tenant_seeded_key_unique";')
    this.addSql('alter table "roles" drop column if exists "seeded_key";')
  }
}
