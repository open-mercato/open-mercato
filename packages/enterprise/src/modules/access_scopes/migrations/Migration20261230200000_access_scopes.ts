import { Migration } from '@mikro-orm/migrations';

export class Migration20261230200000_access_scopes extends Migration {

  override name = 'Migration20261230200000';

  override up(): void | Promise<void> {
    this.addSql(`update "access_scope_record_assignments" as "stale" set "deleted_at" = now(), "updated_at" = now() where "stale"."deleted_at" is null and "stale"."relation" = 'assignee' and "stale"."user_id" is not null and exists (select 1 from "access_scope_record_assignments" as "newer" where "newer"."deleted_at" is null and "newer"."relation" = 'assignee' and "newer"."tenant_id" = "stale"."tenant_id" and "newer"."entity_id" = "stale"."entity_id" and "newer"."record_id" = "stale"."record_id" and "newer"."user_id" = "stale"."user_id" and ("newer"."created_at", "newer"."id") > ("stale"."created_at", "stale"."id"));`);
    this.addSql(`update "access_scope_record_assignments" as "stale" set "deleted_at" = now(), "updated_at" = now() where "stale"."deleted_at" is null and "stale"."relation" = 'assignee' and "stale"."team_id" is not null and exists (select 1 from "access_scope_record_assignments" as "newer" where "newer"."deleted_at" is null and "newer"."relation" = 'assignee' and "newer"."tenant_id" = "stale"."tenant_id" and "newer"."entity_id" = "stale"."entity_id" and "newer"."record_id" = "stale"."record_id" and "newer"."team_id" = "stale"."team_id" and ("newer"."created_at", "newer"."id") > ("stale"."created_at", "stale"."id"));`);
    this.addSql(`create unique index "access_scope_record_assignments_assignee_user_uidx" on "access_scope_record_assignments" ("tenant_id", "entity_id", "record_id", "user_id") where deleted_at is null and relation = 'assignee' and user_id is not null;`);
    this.addSql(`create unique index "access_scope_record_assignments_assignee_team_uidx" on "access_scope_record_assignments" ("tenant_id", "entity_id", "record_id", "team_id") where deleted_at is null and relation = 'assignee' and team_id is not null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "access_scope_record_assignments_assignee_team_uidx";`);
    this.addSql(`drop index if exists "access_scope_record_assignments_assignee_user_uidx";`);
  }

}
