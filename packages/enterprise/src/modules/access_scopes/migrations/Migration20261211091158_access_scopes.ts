import { Migration } from '@mikro-orm/migrations';

export class Migration20261211091158_access_scopes extends Migration {

  override name = 'Migration20261211091158';

  override up(): void | Promise<void> {
    this.addSql(`create table "access_scope_grants" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "subject_kind" text not null, "subject_id" uuid not null, "feature_patterns" jsonb null, "organization_ids" jsonb null, "include_descendants" boolean not null default false, "replaces_general" boolean not null default false, "restrictions" jsonb not null default '{}', "source" text not null default 'manual', "note" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "access_scope_grants_subject_idx" on "access_scope_grants" ("tenant_id", "subject_kind", "subject_id") where deleted_at is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "access_scope_grants" cascade;`);
  }

}
