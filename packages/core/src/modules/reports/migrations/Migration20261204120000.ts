import { Migration } from '@mikro-orm/migrations'

/** Execution tiers, async runs with ProgressJob, result cache TTL and materialised results (spec 3 of the reports roadmap). */
export class Migration20261204120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table "reports_executions" add column if not exists "tier" text null, add column if not exists "progress_job_id" uuid null, add column if not exists "result_attachment_id" uuid null, add column if not exists "cancel_requested_at" timestamptz null, add column if not exists "as_of" timestamptz null, add column if not exists "visibility_fingerprint" text null;`)
    this.addSql(`create index if not exists "reports_executions_requester_idx" on "reports_executions" ("tenant_id","organization_id","requested_by_user_id","created_at");`)
    this.addSql(`create index if not exists "reports_executions_dedupe_idx" on "reports_executions" ("tenant_id","organization_id","report_id","params_hash","status");`)
    this.addSql(`alter table "reports_reports" add column if not exists "materialization_json" jsonb null, add column if not exists "cache_ttl_seconds" int null;`)
    this.addSql(`create table if not exists "reports_materializations" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "report_id" uuid not null, "dashboard_tile_id" text null, "params_hash" text not null, "params_json" jsonb not null, "visibility_fingerprint" text not null, "run_as_user_id" uuid null, "refresh_policy" text not null, "interval_minutes" int null, "status" text not null, "result_json" jsonb null, "row_count" int null, "as_of" timestamptz null, "next_refresh_at" timestamptz not null, "last_error" text null, "created_at" timestamptz not null, "updated_at" timestamptz null, "deleted_at" timestamptz null, constraint "reports_materializations_pkey" primary key ("id"));`)
    this.addSql(`create index if not exists "reports_materializations_scope_idx" on "reports_materializations" ("tenant_id","organization_id","report_id");`)
    this.addSql(`create unique index if not exists "reports_materializations_identity_uniq" on "reports_materializations" ("tenant_id", "organization_id", "report_id", "params_hash", "visibility_fingerprint", coalesce("run_as_user_id", '00000000-0000-0000-0000-000000000000'::uuid)) where deleted_at is null;`)
    this.addSql(`create index if not exists "reports_materializations_due_idx" on "reports_materializations" ("next_refresh_at") where deleted_at is null;`)
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "reports_materializations";`)
    this.addSql(`alter table "reports_reports" drop column if exists "materialization_json", drop column if exists "cache_ttl_seconds";`)
    this.addSql(`drop index if exists "reports_executions_dedupe_idx";`)
    this.addSql(`drop index if exists "reports_executions_requester_idx";`)
    this.addSql(`alter table "reports_executions" drop column if exists "tier", drop column if exists "progress_job_id", drop column if exists "result_attachment_id", drop column if exists "cancel_requested_at", drop column if exists "as_of", drop column if exists "visibility_fingerprint";`)
  }
}
