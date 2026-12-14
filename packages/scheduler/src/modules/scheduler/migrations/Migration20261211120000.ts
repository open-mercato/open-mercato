import { Migration } from '@mikro-orm/migrations'

export class Migration20261211120000 extends Migration {
  async up(): Promise<void> {
    this.addSql(`alter table "scheduled_jobs" add column if not exists "trigger_revision" int not null default 1;`)

    this.addSql(`create table if not exists "scheduled_job_occurrences" ("id" uuid not null default gen_random_uuid(), "scheduled_job_id" uuid not null, "tenant_id" uuid null, "organization_id" uuid null, "scope_type" text not null default 'tenant', "trigger_revision" int not null default 1, "scheduled_at" timestamptz not null, "delivery_state" text not null default 'pending', "execution_state" text not null default 'pending', "lease_owner" text null, "lease_expires_at" timestamptz null, "attempt_count" int not null default 0, "next_retry_at" timestamptz null, "claimed_at" timestamptz null, "settled_at" timestamptz null, "attention_reason" text null, "queue_job_id" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), constraint "scheduled_job_occurrences_pkey" primary key ("id"));`)
    this.addSql(`create unique index if not exists "scheduled_job_occurrences_dedupe_uniq" on "scheduled_job_occurrences" ("scheduled_job_id", "trigger_revision", "scheduled_at");`)
    this.addSql(`create index if not exists "scheduled_job_occurrences_delivery_idx" on "scheduled_job_occurrences" ("delivery_state", "next_retry_at", "lease_expires_at");`)
    this.addSql(`create index if not exists "scheduled_job_occurrences_execution_idx" on "scheduled_job_occurrences" ("execution_state", "claimed_at");`)
    this.addSql(`create index if not exists "scheduled_job_occurrences_settled_idx" on "scheduled_job_occurrences" ("settled_at");`)
    this.addSql(`create index if not exists "scheduled_job_occurrences_scope_idx" on "scheduled_job_occurrences" ("tenant_id", "organization_id");`)

    this.addSql(`create table if not exists "scheduler_trigger_heartbeats" ("id" uuid not null default gen_random_uuid(), "deployment_id" text not null, "provider_id" text not null, "process_instance_id" text not null, "last_seen_at" timestamptz not null default now(), "oldest_pending_at" timestamptz null, "pending_count" int not null default 0, "attention_required_count" int not null default 0, "last_error_code" text null, "updated_at" timestamptz not null default now(), constraint "scheduler_trigger_heartbeats_pkey" primary key ("id"));`)
    this.addSql(`create unique index if not exists "scheduler_trigger_heartbeats_instance_uniq" on "scheduler_trigger_heartbeats" ("deployment_id", "provider_id", "process_instance_id");`)
    this.addSql(`create index if not exists "scheduler_trigger_heartbeats_lookup_idx" on "scheduler_trigger_heartbeats" ("deployment_id", "provider_id", "last_seen_at");`)
  }

  async down(): Promise<void> {
    this.addSql(`drop table if exists "scheduler_trigger_heartbeats" cascade;`)
    this.addSql(`drop table if exists "scheduled_job_occurrences" cascade;`)
    this.addSql(`alter table "scheduled_jobs" drop column if exists "trigger_revision";`)
  }
}
