import { Migration } from '@mikro-orm/migrations'

/**
 * Reporting snapshots and conditional alerts (spec 8 of the reports roadmap):
 * snapshot definitions, captured snapshot rows (encrypted `row_json`), and the
 * schedule alert condition + state columns.
 */
export class Migration20261208120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create table if not exists "reports_snapshots" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "report_id" uuid not null, "owner_user_id" uuid not null, "name" text not null, "cadence" text not null, "timezone" text not null, "params_json" jsonb not null, "retention_days" int not null default 730, "enabled" boolean not null default true, "next_run_at" timestamptz null, "last_run_at" timestamptz null, "last_row_count" int null, "last_error" text null, "failure_count" int not null default 0, "created_at" timestamptz not null, "updated_at" timestamptz null, "deleted_at" timestamptz null, constraint "reports_snapshots_pkey" primary key ("id"));`)
    this.addSql(`create index if not exists "reports_snapshots_scope_idx" on "reports_snapshots" ("tenant_id","organization_id");`)
    this.addSql(`create index if not exists "reports_snapshots_report_idx" on "reports_snapshots" ("report_id");`)
    this.addSql(`create index if not exists "reports_snapshots_next_run_idx" on "reports_snapshots" ("next_run_at") where "enabled" = true and "deleted_at" is null;`)
    this.addSql(`create table if not exists "reports_snapshot_rows" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "snapshot_id" uuid not null, "snapshot_at" timestamptz not null, "row_json" jsonb not null, "created_at" timestamptz not null, constraint "reports_snapshot_rows_pkey" primary key ("id"));`)
    this.addSql(`create index if not exists "reports_snapshot_rows_scope_idx" on "reports_snapshot_rows" ("tenant_id","organization_id","snapshot_id","snapshot_at");`)
    this.addSql(`alter table "reports_schedules" add column if not exists "condition_json" jsonb null, add column if not exists "last_condition_value" jsonb null;`)
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "reports_schedules" drop column if exists "condition_json", drop column if exists "last_condition_value";`)
    this.addSql(`drop table if exists "reports_snapshot_rows";`)
    this.addSql(`drop table if exists "reports_snapshots";`)
  }
}
