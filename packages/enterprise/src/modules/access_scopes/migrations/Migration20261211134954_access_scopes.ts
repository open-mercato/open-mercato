import { Migration } from '@mikro-orm/migrations';

export class Migration20261211134954_access_scopes extends Migration {

  override name = 'Migration20261211134954';

  override up(): void | Promise<void> {
    this.addSql(`create table "access_scope_reporting_closure" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "ancestor_user_id" uuid not null, "descendant_user_id" uuid not null, "depth" int not null, primary key ("id"));`);
    this.addSql(`create index "access_scope_reporting_closure_descendant_idx" on "access_scope_reporting_closure" ("tenant_id", "descendant_user_id");`);
    this.addSql(`alter table "access_scope_reporting_closure" add constraint "access_scope_reporting_closure_edge_uidx" unique ("tenant_id", "ancestor_user_id", "descendant_user_id");`);

    this.addSql(`create table "access_scope_reporting_lines" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "user_id" uuid not null, "manager_user_id" uuid not null, "source" text not null default 'manual', "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "access_scope_reporting_lines_tenant_manager_idx" on "access_scope_reporting_lines" ("tenant_id", "manager_user_id") where deleted_at is null;`);
    this.addSql(`create unique index "access_scope_reporting_lines_tenant_user_uidx" on "access_scope_reporting_lines" ("tenant_id", "user_id") where deleted_at is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "access_scope_reporting_lines" cascade;`);
    this.addSql(`drop table if exists "access_scope_reporting_closure" cascade;`);
  }

}
