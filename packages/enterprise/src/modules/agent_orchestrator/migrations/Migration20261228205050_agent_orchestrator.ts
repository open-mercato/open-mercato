import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261228205050_agent_orchestrator extends Migration {
  override name = 'Migration20261228205050_agent_orchestrator'

  override up(): void {
    this.addSql(`create table "agent_definitions" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "agent_id" varchar(120) not null, "slug" varchar(64) not null, "version" int not null, "lifecycle" varchar(20) not null default 'draft', "definition_hash" varchar(80) not null, "label" varchar(160) not null, "description" text not null, "agent_type" varchar(32) not null, "result_kind" varchar(20) not null, "instructions" text not null, "tools" jsonb not null, "skills" jsonb not null, "allowed_actions" jsonb null, "facts" jsonb null, "outcome_schema" jsonb not null, "default_provider" varchar(64) null, "default_model" varchar(160) null, "model_settings" jsonb null, "max_steps" int null, "sample_input" jsonb null, "required_features" jsonb not null, "created_by_user_id" uuid null, "published_by_user_id" uuid null, "published_at" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`)
    this.addSql(`create index "agent_definitions_org_lifecycle_idx" on "agent_definitions" ("tenant_id", "organization_id", "lifecycle", "updated_at" desc) where "deleted_at" is null;`)
    this.addSql(`create unique index "agent_definitions_one_draft_uq" on "agent_definitions" ("tenant_id", "organization_id", "agent_id") where "lifecycle" = 'draft' and "deleted_at" is null;`)
    this.addSql(`create unique index "agent_definitions_one_published_uq" on "agent_definitions" ("tenant_id", "organization_id", "agent_id") where "lifecycle" = 'published' and "deleted_at" is null;`)
    this.addSql(`alter table "agent_definitions" add constraint "agent_definitions_scope_agent_version_uq" unique ("tenant_id", "organization_id", "agent_id", "version");`)
    this.addSql(
      buildEncryptionMapBackfillSql({
        entityId: 'agent_orchestrator:agent_definition',
        fields: [{ field: 'instructions' }, { field: 'sample_input' }],
      }),
    )
  }

  override down(): void {
    this.addSql(`drop table if exists "agent_definitions" cascade;`)
    this.addSql(
      `do $$ begin
  if to_regclass('encryption_maps') is not null then
    update "encryption_maps"
    set "deleted_at" = now(), "is_active" = false, "updated_at" = now()
    where "entity_id" = 'agent_orchestrator:agent_definition'
      and "deleted_at" is null;
  end if;
end $$;`,
    )
  }
}
