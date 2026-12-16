import { Migration } from '@mikro-orm/migrations'

export class Migration20261216120000_translation_reindex_outbox extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table "entity_translation_reindex_outbox" ("id" uuid not null default gen_random_uuid(), "entity_type" text not null, "entity_id" text not null, "organization_id" uuid null, "tenant_id" uuid null, "event_id" text not null, "dispatch_token" uuid not null default gen_random_uuid(), "attempts" int not null default 0, "last_error" text null, "next_attempt_at" timestamptz not null default now(), "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), constraint "entity_translation_reindex_outbox_pkey" primary key ("id"));`)
    this.addSql(`create unique index "entity_translation_reindex_outbox_scope_uq" on "entity_translation_reindex_outbox" ("entity_type", "entity_id", coalesce("organization_id", '00000000-0000-0000-0000-000000000000'::uuid), coalesce("tenant_id", '00000000-0000-0000-0000-000000000000'::uuid));`)
    this.addSql(`create index "entity_translation_reindex_outbox_tenant_due_idx" on "entity_translation_reindex_outbox" ("tenant_id", "next_attempt_at");`)
    this.addSql(`create index "entity_translation_reindex_outbox_due_idx" on "entity_translation_reindex_outbox" ("next_attempt_at");`)
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "entity_translation_reindex_outbox" cascade;`)
  }

}
