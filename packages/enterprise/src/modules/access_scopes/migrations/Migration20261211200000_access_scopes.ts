import { Migration } from '@mikro-orm/migrations';

export class Migration20261211200000_access_scopes extends Migration {

  override name = 'Migration20261211200000';

  override up(): void | Promise<void> {
    this.addSql(`create table "access_scope_field_policies" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "entity_id" text not null, "field" text not null, "default_access" text not null, "mask_rule" jsonb null, "reveal_features" jsonb not null default '[]', "edit_features" jsonb not null default '[]', "reveal_requires_action" boolean not null default false, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create unique index "access_scope_field_policies_tenant_entity_field_uidx" on "access_scope_field_policies" ("tenant_id", "entity_id", "field") where deleted_at is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "access_scope_field_policies" cascade;`);
  }

}
