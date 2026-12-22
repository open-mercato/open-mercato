import { Migration } from '@mikro-orm/migrations';

export class Migration20261214120000_elevenlabs extends Migration {

  override name = 'Migration20261214120000';

  override up(): void | Promise<void> {
    this.addSql(`create table "elevenlabs_agent_bindings" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "key" text not null, "route_key" text not null, "name" text not null, "ao_agent_id" text not null default 'elevenlabs.voice_conversation', "remote_agent_id" text not null, "remote_branch_id" text null, "channels" jsonb not null, "allowed_tools" jsonb not null, "variable_mapping" jsonb not null, "max_duration_seconds" int not null default 600, "ring_timeout_seconds" int not null default 60, "config_snapshot" jsonb null, "snapshot_version_id" text null, "snapshot_fetched_at" timestamptz null, "remote_updated_at" timestamptz null, "provisioned_tools" jsonb not null, "is_active" boolean not null default true, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "elevenlabs_agent_bindings_scope_idx" on "elevenlabs_agent_bindings" ("tenant_id", "organization_id");`);
    this.addSql(`create unique index "elevenlabs_agent_bindings_key_unique" on "elevenlabs_agent_bindings" ("tenant_id", "organization_id", "key") where deleted_at is null;`);
    this.addSql(`create unique index "elevenlabs_agent_bindings_route_key_unique" on "elevenlabs_agent_bindings" ("route_key");`);

    this.addSql(`create table "elevenlabs_conversations" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "binding_id" uuid not null, "agent_run_id" uuid null, "phone_call_id" uuid null, "remote_conversation_id" text null, "channel" text not null, "status" text not null, "subject_entity_type" text null, "subject_id" uuid null, "invitee_kind" text not null, "invitee_ref" text not null, "context" jsonb null, "deadline_at" timestamptz not null, "outcome" text null, "requested_at" timestamptz not null, "answered_at" timestamptz null, "ended_at" timestamptz null, "last_error" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "elevenlabs_conversations_status_idx" on "elevenlabs_conversations" ("organization_id", "status", "created_at");`);
    this.addSql(`create index "elevenlabs_conversations_binding_idx" on "elevenlabs_conversations" ("binding_id");`);
    this.addSql(`create unique index "elevenlabs_conversations_remote_unique" on "elevenlabs_conversations" ("remote_conversation_id") where remote_conversation_id is not null;`);

    this.addSql(`create table "elevenlabs_webhook_receipts" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid null, "organization_id" uuid null, "remote_conversation_id" text not null, "event_type" text not null, "received_at" timestamptz not null, "processed_at" timestamptz null, "status" text not null default 'received', "created_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`alter table "elevenlabs_webhook_receipts" add constraint "elevenlabs_webhook_receipts_event_unique" unique ("remote_conversation_id", "event_type");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "elevenlabs_webhook_receipts" cascade;`);
    this.addSql(`drop table if exists "elevenlabs_conversations" cascade;`);
    this.addSql(`drop table if exists "elevenlabs_agent_bindings" cascade;`);
  }

}
