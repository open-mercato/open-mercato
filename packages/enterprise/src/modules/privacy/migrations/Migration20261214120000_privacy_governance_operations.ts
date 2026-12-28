import { Migration } from '@mikro-orm/migrations'

export class Migration20261214120000_privacy_governance_operations extends Migration {
  override name = 'Migration20261214120000'

  override async up(): Promise<void> {
    this.addSql(`
      create table if not exists "privacy_governance_plans" (
        "id" uuid not null default gen_random_uuid(),
        "token_hash" text not null,
        "plan_digest" text not null,
        "kind" text not null,
        "tenant_id" uuid not null,
        "actor_user_id" text not null,
        "actor_is_api_key" boolean not null default false,
        "policy_snapshot_json" jsonb not null,
        "target_deleted_at" timestamptz null,
        "confirmation_phrase" text null,
        "can_apply" boolean not null default true,
        "status" text not null default 'active',
        "expires_at" timestamptz not null,
        "consumed_at" timestamptz null,
        "consumed_operation_id" uuid null,
        "created_at" timestamptz not null default now(),
        "updated_at" timestamptz not null default now(),
        constraint "privacy_governance_plans_pkey" primary key ("id")
      );
    `)
    this.addSql(
      `create unique index if not exists "privacy_governance_plans_token_hash_unique" on "privacy_governance_plans" ("token_hash");`,
    )
    this.addSql(
      `create index if not exists "privacy_governance_plans_tenant_kind_expires_idx" on "privacy_governance_plans" ("tenant_id", "kind", "expires_at");`,
    )
    this.addSql(
      `create index if not exists "privacy_governance_plans_actor_kind_idx" on "privacy_governance_plans" ("actor_user_id", "kind", "created_at");`,
    )

    this.addSql(`
      create table if not exists "privacy_governance_operations" (
        "id" uuid not null default gen_random_uuid(),
        "kind" text not null,
        "trigger_source" text not null default 'manual_api',
        "tenant_id" uuid not null,
        "actor_user_id" text null,
        "actor_is_api_key" boolean not null default false,
        "plan_id" uuid null,
        "plan_digest" text not null,
        "status" text not null,
        "lease_id" uuid null,
        "lease_expires_at" timestamptz null,
        "attempt_count" integer not null default 0,
        "counts_json" jsonb not null default '{}'::jsonb,
        "unresolved_stores_json" jsonb not null default '[]'::jsonb,
        "policy_snapshot_json" jsonb null,
        "last_error_code" text null,
        "started_at" timestamptz null,
        "completed_at" timestamptz null,
        "created_at" timestamptz not null default now(),
        "updated_at" timestamptz not null default now(),
        constraint "privacy_governance_operations_pkey" primary key ("id")
      );
    `)
    this.addSql(
      `create unique index if not exists "privacy_governance_operations_one_active_per_tenant_kind" on "privacy_governance_operations" ("tenant_id", "kind") where "status" in ('queued', 'running');`,
    )
    this.addSql(
      `create index if not exists "privacy_governance_operations_tenant_kind_created_idx" on "privacy_governance_operations" ("tenant_id", "kind", "created_at");`,
    )
    this.addSql(
      `create index if not exists "privacy_governance_operations_status_lease_idx" on "privacy_governance_operations" ("status", "lease_expires_at");`,
    )
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "privacy_governance_operations";`)
    this.addSql(`drop table if exists "privacy_governance_plans";`)
  }
}
