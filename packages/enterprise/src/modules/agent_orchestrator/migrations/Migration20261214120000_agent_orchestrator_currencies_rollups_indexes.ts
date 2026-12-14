import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261214120000_agent_orchestrator_currencies_rollups_indexes extends Migration {
  override name = 'Migration20261214120000_agent_orchestrator_currencies_rollups_indexes'

  override up(): void {
    // ── process_instances: separate subject_currency and cost_currency, partial idempotency & filter indexes ──
    this.addSql(`alter table "process_instances" add column "subject_currency" varchar(3) null, add column "cost_currency" varchar(3) null;`)
    this.addSql(`
      update "process_instances"
      set
        "cost_currency" = case when "cost_minor" is not null then "currency" else null end,
        "subject_currency" = case when "subject_value_minor" is not null and "cost_minor" is null then "currency" else null end
      where "currency" is not null;
    `)
    this.addSql(`alter table "process_instances" drop column "currency";`)
    this.addSql(`drop index if exists "process_instances_idempotency_uq";`)
    this.addSql(
      `create unique index "process_instances_idempotency_uq" on "process_instances" ("organization_id", "process_definition_id", "idempotency_key") where "idempotency_key" is not null and "deleted_at" is null;`,
    )
    this.addSql(
      `create index "process_instances_waiting_since_idx" on "process_instances" ("organization_id", "waiting_since") where "waiting_since" is not null;`,
    )
    this.addSql(
      `create index "process_instances_subject_fraud_idx" on "process_instances" ("organization_id", "subject_fraud") where "subject_fraud" = true;`,
    )
    this.addSql(`create index "process_instances_subject_type_idx" on "process_instances" ("organization_id", "subject_type");`)

    // ── agent_eval_case_runs: widen cost_minor to bigint, add currency, index agent_run_id ──
    this.addSql(`alter table "agent_eval_case_runs" alter column "cost_minor" type bigint using ("cost_minor"::bigint);`)
    this.addSql(`alter table "agent_eval_case_runs" add column "currency" varchar(3) null;`)
    this.addSql(`create index "agent_eval_case_runs_run_idx" on "agent_eval_case_runs" ("agent_run_id");`)

    // ── agent_metric_rollups: add window_key + updated_at, unique upsert key + computed_at index ──
    this.addSql(`alter table "agent_metric_rollups" add column "window_key" varchar(16) null, add column "updated_at" timestamptz null;`)
    this.addSql(`
      update "agent_metric_rollups"
      set
        "window_key" = case
          when extract(epoch from ("window_end" - "window_start")) <= 86400 + 300 then '24h'
          when extract(epoch from ("window_end" - "window_start")) <= 604800 + 300 then '7d'
          when extract(epoch from ("window_end" - "window_start")) <= 2592000 + 300 then '30d'
          else '90d'
        end,
        "updated_at" = coalesce("computed_at", "created_at", now())
      where "window_key" is null or "updated_at" is null;
    `)
    this.addSql(`
      delete from "agent_metric_rollups" a
      using "agent_metric_rollups" b
      where a."organization_id" = b."organization_id"
        and a."agent_id" = b."agent_id"
        and a."window_key" = b."window_key"
        and a."window_start" = b."window_start"
        and (
          a."computed_at" < b."computed_at"
          or (a."computed_at" = b."computed_at" and a."id"::text < b."id"::text)
        );
    `)
    this.addSql(`alter table "agent_metric_rollups" alter column "window_key" set not null, alter column "updated_at" set not null;`)
    this.addSql(`drop index if exists "agent_metric_rollups_lookup_idx";`)
    this.addSql(
      `alter table "agent_metric_rollups" add constraint "agent_metric_rollups_org_agent_window_uq" unique ("organization_id", "agent_id", "window_key", "window_start");`,
    )
    this.addSql(`create index "agent_metric_rollups_org_computed_idx" on "agent_metric_rollups" ("organization_id", "computed_at");`)

    // ── agent_runs: partial org-scoped external_run_id unique + org-scoped rollup & workflow indexes ──
    this.addSql(`alter table "agent_runs" drop constraint if exists "agent_runs_runtime_external_uq";`)
    this.addSql(
      `create unique index "agent_runs_runtime_external_uq" on "agent_runs" ("organization_id", "runtime", "external_run_id") where "deleted_at" is null and "external_run_id" is not null;`,
    )
    this.addSql(`drop index if exists "agent_runs_agent_def_idx";`)
    this.addSql(`create index "agent_runs_org_agent_source_created_idx" on "agent_runs" ("organization_id", "agent_id", "source", "created_at");`)
    this.addSql(`create index "agent_runs_workflow_instance_idx" on "agent_runs" ("organization_id", "workflow_instance_id");`)

    // ── agent_eval_assertions: partial unique key over live rows ──
    this.addSql(`alter table "agent_eval_assertions" drop constraint if exists "agent_eval_assertions_key_uq";`)
    this.addSql(
      `create unique index "agent_eval_assertions_key_uq" on "agent_eval_assertions" ("organization_id", "applies_to", "key") where "deleted_at" is null;`,
    )

    // ── agent_run_artifacts: partial unique sha/file_name over live rows ──
    this.addSql(`alter table "agent_run_artifacts" drop constraint if exists "agent_run_artifacts_run_sha_uq";`)
    this.addSql(
      `create unique index "agent_run_artifacts_run_sha_uq" on "agent_run_artifacts" ("run_id", "sha256", "file_name") where "deleted_at" is null;`,
    )

    // ── High-impact missing indexes & duplicate index cleanup ──
    this.addSql(`create index "agent_proposals_workflow_instance_idx" on "agent_proposals" ("organization_id", "workflow_instance_id");`)
    this.addSql(
      `create index "agent_proposals_org_source_disposition_created_idx" on "agent_proposals" ("organization_id", "source", "disposition", "created_at");`,
    )
    this.addSql(
      `create index "agent_spans_tenant_org_kind_created_idx" on "agent_spans" ("tenant_id", "organization_id", "kind", "created_at", "id");`,
    )
    this.addSql(
      `create index "agent_context_bundles_payload_ref_idx" on "agent_context_bundles" ("tenant_id", "organization_id", "created_at", "id") where "payload_ref" is not null;`,
    )
    this.addSql(
      `create index "agent_eval_cases_source_idx" on "agent_eval_cases" ("organization_id", "agent_definition_id", "source_type", "source_id");`,
    )
    this.addSql(
      `create index "agent_eval_suite_runs_agent_version_idx" on "agent_eval_suite_runs" ("organization_id", "agent_definition_id", "eval_set_version", "created_at");`,
    )
    this.addSql(`drop index if exists "agent_run_sessions_token_idx";`)
    this.addSql(`create index "agent_run_sessions_tenant_org_idx" on "agent_run_sessions" ("tenant_id", "organization_id");`)

    // ── Encryption maps: existing tenants only get map rules at creation, so add the newly encrypted fields ──
    this.addSql(buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:agent_run', fields: [{ field: 'error_message' }] }))
    this.addSql(buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:agent_proposal', fields: [{ field: 'disposition_reason' }] }))
    this.addSql(
      buildEncryptionMapBackfillSql({
        entityId: 'agent_orchestrator:agent_correction',
        fields: [{ field: 'proposed_value' }, { field: 'corrected_value' }, { field: 'reason' }],
      }),
    )
    this.addSql(buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:agent_run_session', fields: [{ field: 'outcome' }] }))
    this.addSql(buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:agent_tool_call', fields: [{ field: 'error_message' }] }))
  }

  override down(): void {
    this.addSql(`drop index if exists "agent_run_sessions_tenant_org_idx";`)
    this.addSql(`create index "agent_run_sessions_token_idx" on "agent_run_sessions" ("session_token");`)
    this.addSql(`drop index if exists "agent_eval_suite_runs_agent_version_idx";`)
    this.addSql(`drop index if exists "agent_eval_cases_source_idx";`)
    this.addSql(`drop index if exists "agent_context_bundles_payload_ref_idx";`)
    this.addSql(`drop index if exists "agent_spans_tenant_org_kind_created_idx";`)
    this.addSql(`drop index if exists "agent_proposals_org_source_disposition_created_idx";`)
    this.addSql(`drop index if exists "agent_proposals_workflow_instance_idx";`)

    this.addSql(`drop index if exists "agent_run_artifacts_run_sha_uq";`)
    this.addSql(`alter table "agent_run_artifacts" add constraint "agent_run_artifacts_run_sha_uq" unique ("run_id", "sha256", "file_name");`)

    this.addSql(`drop index if exists "agent_eval_assertions_key_uq";`)
    this.addSql(`alter table "agent_eval_assertions" add constraint "agent_eval_assertions_key_uq" unique ("organization_id", "applies_to", "key");`)

    this.addSql(`drop index if exists "agent_runs_workflow_instance_idx";`)
    this.addSql(`drop index if exists "agent_runs_org_agent_source_created_idx";`)
    this.addSql(`create index "agent_runs_agent_def_idx" on "agent_runs" ("agent_id", "created_at");`)
    this.addSql(`drop index if exists "agent_runs_runtime_external_uq";`)
    this.addSql(`alter table "agent_runs" add constraint "agent_runs_runtime_external_uq" unique ("runtime", "external_run_id");`)

    this.addSql(`drop index if exists "agent_metric_rollups_org_computed_idx";`)
    this.addSql(`alter table "agent_metric_rollups" drop constraint if exists "agent_metric_rollups_org_agent_window_uq";`)
    this.addSql(`create index "agent_metric_rollups_lookup_idx" on "agent_metric_rollups" ("organization_id", "agent_id", "window_start");`)
    this.addSql(`alter table "agent_metric_rollups" drop column "window_key", drop column "updated_at";`)

    this.addSql(`drop index if exists "agent_eval_case_runs_run_idx";`)
    this.addSql(`alter table "agent_eval_case_runs" drop column "currency";`)
    this.addSql(`alter table "agent_eval_case_runs" alter column "cost_minor" type int using ("cost_minor"::int);`)

    this.addSql(`drop index if exists "process_instances_subject_type_idx";`)
    this.addSql(`drop index if exists "process_instances_subject_fraud_idx";`)
    this.addSql(`drop index if exists "process_instances_waiting_since_idx";`)
    this.addSql(`drop index if exists "process_instances_idempotency_uq";`)
    this.addSql(
      `create unique index "process_instances_idempotency_uq" on "process_instances" ("organization_id", "process_definition_id", "idempotency_key") where "idempotency_key" is not null;`,
    )
    this.addSql(`alter table "process_instances" add column "currency" varchar(3) null;`)
    this.addSql(`update "process_instances" set "currency" = coalesce("cost_currency", "subject_currency");`)
    this.addSql(`alter table "process_instances" drop column "subject_currency", drop column "cost_currency";`)
  }
}
