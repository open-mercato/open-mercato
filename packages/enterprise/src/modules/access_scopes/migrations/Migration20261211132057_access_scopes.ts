import { Migration } from '@mikro-orm/migrations';

export class Migration20261211132057_access_scopes extends Migration {

  override name = 'Migration20261211132057';

  override up(): void | Promise<void> {
    this.addSql(`create table "access_scope_visibility_policies" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "entity_id" text not null, "read_rule" text not null default 'open', "read_include_team" boolean not null default false, "read_include_subordinates" boolean not null default false, "write_rule" text null, "write_include_team" boolean null, "write_include_subordinates" boolean null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create unique index "access_scope_visibility_policies_tenant_entity_uidx" on "access_scope_visibility_policies" ("tenant_id", "entity_id") where deleted_at is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "access_scope_visibility_policies" cascade;`);
  }

}
