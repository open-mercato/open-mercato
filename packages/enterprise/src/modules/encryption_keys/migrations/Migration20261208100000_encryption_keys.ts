import { Migration } from '@mikro-orm/migrations'

export class Migration20261208100000_encryption_keys extends Migration {
  override name = 'Migration20261208100000_encryption_keys'

  override up(): void | Promise<void> {
    this.addSql(`create table "enterprise_kms_bindings" ("id" uuid not null default gen_random_uuid(), "singleton_key" text not null default 'default', "status" text not null, "deployment_namespace" text not null, "driver_id" text null, "edition" text not null default 'enterprise', "profile_id" text null, "settings_revision" text null, "allowed_kek_refs" jsonb not null default '[]'::jsonb, "epoch" int not null default 1, "maintenance_fence_reason" text null, "maintenance_checkpoint_id" uuid null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), primary key ("id"));`)
    this.addSql(`alter table "enterprise_kms_bindings" add constraint "enterprise_kms_bindings_singleton_key_unique" unique ("singleton_key");`)

    this.addSql(`create table "enterprise_kms_scopes" ("id" uuid not null default gen_random_uuid(), "deployment_namespace" text not null, "scope_kind" text not null, "logical_key_id" text not null, "status" text not null, "active_generation" int null, "active_wrapper_revision" int null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), primary key ("id"));`)
    this.addSql(`alter table "enterprise_kms_scopes" add constraint "enterprise_kms_scopes_ns_kind_key_unique" unique ("deployment_namespace", "scope_kind", "logical_key_id");`)

    this.addSql(`create table "enterprise_kms_dek_envelopes" ("id" uuid not null default gen_random_uuid(), "scope_id" uuid not null, "deployment_namespace" text not null, "scope_kind" text not null, "logical_key_id" text not null, "generation" int not null, "wrapper_revision" int not null, "driver_id" text not null, "profile_id" text not null, "settings_revision" text not null, "kek_ref" text not null, "wrap_format" text not null, "context_digest" text not null, "wrapped_dek_blob" bytea not null, "status" text not null, "binding_epoch" int not null, "activated_at" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), primary key ("id"));`)
    this.addSql(`alter table "enterprise_kms_dek_envelopes" add constraint "enterprise_kms_dek_envelopes_slot_rev_unique" unique ("deployment_namespace", "logical_key_id", "generation", "wrapper_revision");`)
    this.addSql(`create index "enterprise_kms_dek_envelopes_scope_status_idx" on "enterprise_kms_dek_envelopes" ("scope_id", "status");`)
    this.addSql(`create unique index "enterprise_kms_dek_envelopes_one_active_idx" on "enterprise_kms_dek_envelopes" ("deployment_namespace", "logical_key_id", "generation") where status = 'active';`)

    this.addSql(`create table "enterprise_kms_maintenance_checkpoints" ("id" uuid not null default gen_random_uuid(), "kind" text not null, "status" text not null, "source_profile" text not null, "source_driver_id" text not null, "target_profile" text not null, "target_driver_id" text not null, "deployment_namespace" text not null, "base_epoch" int not null, "target_epoch" int not null, "scope_inventory" jsonb not null default '[]'::jsonb, "recovery_artifact_ref" text null, "ciphertext_rewritten" boolean not null default false, "summary" jsonb null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), primary key ("id"));`)
    this.addSql(`create index "enterprise_kms_checkpoints_status_idx" on "enterprise_kms_maintenance_checkpoints" ("status", "created_at");`)
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "enterprise_kms_maintenance_checkpoints" cascade;`)
    this.addSql(`drop table if exists "enterprise_kms_dek_envelopes" cascade;`)
    this.addSql(`drop table if exists "enterprise_kms_scopes" cascade;`)
    this.addSql(`drop table if exists "enterprise_kms_bindings" cascade;`)
  }
}
