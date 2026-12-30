import { Migration } from '@mikro-orm/migrations';

export class Migration20261212100000_access_scopes extends Migration {

  override name = 'Migration20261212100000';

  override up(): void | Promise<void> {
    this.addSql(`update "access_scope_record_assignments" as "stale" set "deleted_at" = now(), "updated_at" = now() where "stale"."deleted_at" is null and "stale"."relation" = 'owner' and exists (select 1 from "access_scope_record_assignments" as "newer" where "newer"."deleted_at" is null and "newer"."relation" = 'owner' and "newer"."tenant_id" = "stale"."tenant_id" and "newer"."entity_id" = "stale"."entity_id" and "newer"."record_id" = "stale"."record_id" and ("newer"."created_at", "newer"."id") > ("stale"."created_at", "stale"."id"));`);
    this.addSql(`create unique index "access_scope_record_assignments_owner_uidx" on "access_scope_record_assignments" ("tenant_id", "entity_id", "record_id") where deleted_at is null and relation = 'owner';`);
  }

  override down(): void | Promise<void> {
    // Note: deduplicating soft-deletes of stale owner assignment rows in up() is one-way; down() drops the index only.
    this.addSql(`drop index if exists "access_scope_record_assignments_owner_uidx";`);
  }

}
