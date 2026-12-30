import { Migration } from '@mikro-orm/migrations';

export class Migration20261211110334_access_scopes extends Migration {

  override name = 'Migration20261211110334';

  override up(): void | Promise<void> {
    this.addSql(`create table "access_scope_dimensions" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "code" text not null, "label" text not null, "value_source" text not null, "dictionary_id" uuid null, "multi_value" boolean not null default true, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create unique index "access_scope_dimensions_tenant_code_uidx" on "access_scope_dimensions" ("tenant_id", "code") where deleted_at is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "access_scope_dimensions" cascade;`);
  }

}
