import { Migration } from '@mikro-orm/migrations';

export class Migration20261211170000_access_scopes extends Migration {

  override name = 'Migration20261211170000';

  override up(): void | Promise<void> {
    this.addSql(`create table "access_scope_record_shares" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid null, "entity_id" text not null, "record_id" uuid not null, "grantee_kind" text not null, "grantee_id" uuid not null, "access" text not null default 'read', "shared_by_user_id" text null, "source" text not null default 'manual', "note" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create unique index "access_scope_record_shares_live_uidx" on "access_scope_record_shares" ("tenant_id", "entity_id", "record_id", "grantee_kind", "grantee_id") where deleted_at is null;`);
    this.addSql(`create index "access_scope_record_shares_grantee_idx" on "access_scope_record_shares" ("tenant_id", "entity_id", "grantee_kind", "grantee_id") where deleted_at is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "access_scope_record_shares" cascade;`);
  }

}
