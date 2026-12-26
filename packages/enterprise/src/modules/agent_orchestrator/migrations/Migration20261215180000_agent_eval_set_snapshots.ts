import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261215180000_agent_eval_set_snapshots extends Migration {
  override name = 'Migration20261215180000_agent_eval_set_snapshots'

  override up(): void {
    // ── agent_eval_set_snapshots: one frozen manifest per (org, agent, content hash) ──
    this.addSql(
      `create table "agent_eval_set_snapshots" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "agent_definition_id" varchar(100) not null, "version" varchar(100) not null, "label" varchar(100) null, "source" varchar(20) null, "case_count" int not null, "assertion_count" int not null, "case_ids" text[] not null, "manifest" jsonb not null, "created_at" timestamptz not null, primary key ("id"));`,
    )
    this.addSql(
      `create index "agent_eval_set_snapshots_tenant_org_idx" on "agent_eval_set_snapshots" ("tenant_id", "organization_id");`,
    )
    this.addSql(
      `create index "agent_eval_set_snapshots_case_ids_idx" on "agent_eval_set_snapshots" using gin ("case_ids");`,
    )
    this.addSql(
      `alter table "agent_eval_set_snapshots" add constraint "agent_eval_set_snapshots_version_uq" unique ("organization_id", "agent_definition_id", "version");`,
    )

    // ── agent_eval_suite_runs: run metadata leaves the encrypted summary ──
    this.addSql(
      `alter table "agent_eval_suite_runs" add column "eval_set_snapshot_id" uuid null, add column "manifest_hash" varchar(100) null, add column "agent_version" varchar(50) null, add column "call_settings" jsonb null, add column "tool_summary" jsonb null, add column "mock_summary" jsonb null, add column "model_mode" varchar(20) null, add column "updated_at" timestamptz null;`,
    )
    // A snapshot-pinned run's pin IS the manifest hash it replayed; label pins and
    // ad-hoc runs keep a null hash (their frozen body is encrypted and unreadable here).
    this.addSql(
      `update "agent_eval_suite_runs" set "manifest_hash" = "eval_set_version" where "manifest_hash" is null and "eval_set_version" ~ '^sha256:[0-9a-f]{64}$';`,
    )
    // The agent version a run measured comes from plain agent_runs columns, so it is
    // stamped here the way suite completion stamps it: the newest versioned case run.
    this.addSql(
      `update "agent_eval_suite_runs" as "suite" set "agent_version" = (select "run"."agent_version" from "agent_eval_case_runs" as "case_run" join "agent_runs" as "run" on "run"."id" = "case_run"."agent_run_id" and "run"."tenant_id" = "case_run"."tenant_id" and "run"."organization_id" = "case_run"."organization_id" where "case_run"."suite_run_id" = "suite"."id" and "case_run"."tenant_id" = "suite"."tenant_id" and "case_run"."organization_id" = "suite"."organization_id" and "run"."agent_version" is not null order by "run"."created_at" desc limit 1) where "suite"."agent_version" is null;`,
    )
    this.addSql(
      `update "agent_eval_suite_runs" set "updated_at" = coalesce("finished_at", "started_at", "created_at") where "updated_at" is null;`,
    )
    this.addSql(`alter table "agent_eval_suite_runs" alter column "updated_at" set not null;`)
    this.addSql(
      `create index "agent_eval_suite_runs_snapshot_idx" on "agent_eval_suite_runs" ("eval_set_snapshot_id");`,
    )
    this.addSql(
      `create index "agent_eval_suite_runs_manifest_hash_idx" on "agent_eval_suite_runs" ("organization_id", "agent_definition_id", "manifest_hash");`,
    )

    // ── existing tenant encryption maps: newly encrypted columns ──
    this.addSql(
      buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:agent_eval_set_snapshot', fields: [{ field: 'manifest' }] }),
    )
    this.addSql(
      buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:agent_eval_suite_run', fields: [{ field: 'mock_summary' }] }),
    )
  }

  override down(): void {
    this.addSql(`drop index if exists "agent_eval_suite_runs_manifest_hash_idx";`)
    this.addSql(`drop index if exists "agent_eval_suite_runs_snapshot_idx";`)
    this.addSql(
      `alter table "agent_eval_suite_runs" drop column "eval_set_snapshot_id", drop column "manifest_hash", drop column "agent_version", drop column "call_settings", drop column "tool_summary", drop column "mock_summary", drop column "model_mode", drop column "updated_at";`,
    )
    this.addSql(`drop table if exists "agent_eval_set_snapshots" cascade;`)
  }
}
