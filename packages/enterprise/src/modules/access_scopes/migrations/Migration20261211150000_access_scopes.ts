import { Migration } from '@mikro-orm/migrations';

export class Migration20261211150000_access_scopes extends Migration {

  override name = 'Migration20261211150000';

  override up(): void | Promise<void> {
    this.addSql(`create table "access_scope_record_assignments" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid null, "entity_id" text not null, "record_id" uuid not null, "user_id" uuid null, "team_id" uuid null, "relation" text not null default 'assignee', "assigned_by_user_id" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "access_scope_record_assignments_record_idx" on "access_scope_record_assignments" ("tenant_id", "entity_id", "record_id") where deleted_at is null;`);
    this.addSql(`create index "access_scope_record_assignments_user_idx" on "access_scope_record_assignments" ("tenant_id", "entity_id", "user_id", "relation") where deleted_at is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "access_scope_record_assignments" cascade;`);
  }

}
