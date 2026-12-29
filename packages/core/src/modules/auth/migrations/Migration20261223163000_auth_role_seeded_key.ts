import { Migration } from '@mikro-orm/migrations'

export class Migration20261223163000_auth_role_seeded_key extends Migration {
  override up(): void {
    this.addSql('alter table "roles" add column if not exists "seeded_key" text null;')
    // Backfill only `superadmin` and `admin`, which were already reserved by auth role
    // create/update commands prior to this migration so no unprivileged custom role could
    // assume those names. Never infer `employee` or module-declared role provenance
    // (`owner`, `manager`, `operator`, etc.) from mutable `roles.name`: because `employee`
    // was previously writable via role CRUD, a renamed original `employee` plus a
    // replacement custom `employee` role cannot be distinguished safely by name alone and
    // must remain unbound for operator audit and explicit primary-key binding.
    this.addSql(
      `update "roles" set "seeded_key" = "name" where "name" in ('superadmin', 'admin') and "deleted_at" is null and "seeded_key" is null;`,
    )
    this.addSql(
      'create unique index if not exists "roles_tenant_seeded_key_unique" on "roles" ("tenant_id", "seeded_key") where "seeded_key" is not null and "deleted_at" is null;',
    )
  }

  override down(): void {
    this.addSql('drop index if exists "roles_tenant_seeded_key_unique";')
    this.addSql('alter table "roles" drop column if exists "seeded_key";')
  }
}
