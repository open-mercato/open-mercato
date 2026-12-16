import { Migration } from '@mikro-orm/migrations'

const UUID_PATTERN = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`

export class Migration20261216120000_agent_orchestrator_entity_hygiene extends Migration {
  override name = 'Migration20261216120000_agent_orchestrator_entity_hygiene'

  override up(): void {
    // ── process_definitions: drop never-read presentation/outcome stand-ins ──
    this.addSql(`alter table "process_definitions" drop column if exists "outcome_schema", drop column if exists "ui_metadata";`)

    // ── process_instances: drop routing columns nothing ever wrote ──
    this.addSql(`alter table "process_instances" drop column if exists "assignee_user_id", drop column if exists "team_id";`)

    // ── agent_runs: context routing lives on agent_context_bundles; nothing stamped human_confirmed_at ──
    this.addSql(`alter table "agent_runs" drop column if exists "context_routing", drop column if exists "human_confirmed_at";`)

    // ── process_definitions: the authoring mode is a column, not a workflow-id string match ──
    this.addSql(`alter table "process_definitions" add column "workflow_mode" varchar(20) not null default 'workflow';`)
    this.addSql(`update "process_definitions" set "workflow_mode" = 'single_agent' where "workflow_id" = 'process_' || replace("id"::text, '-', '');`)

    // ── process_instances: status flags leave the display-only subject_facets jsonb ──
    this.addSql(`alter table "process_instances" add column "docs_requested" boolean not null default false, add column "question_open" boolean not null default false;`)
    this.addSql(`
      update "process_instances" set
        "docs_requested" = coalesce("subject_facets"->'docsRequested' = 'true'::jsonb, false),
        "question_open" = coalesce("subject_facets"->'questionOpen' = 'true'::jsonb, false),
        "subject_facets" = nullif("subject_facets" - 'docsRequested' - 'questionOpen', '{}'::jsonb)
      where jsonb_typeof("subject_facets") = 'object';
    `)

    // ── process_instances: trigger provenance as indexed columns for the debounce probe ──
    this.addSql(`alter table "process_instances" add column "triggered_by_kind" varchar(32) null, add column "triggered_by_ref" varchar(255) null;`)
    this.addSql(`
      update "process_instances" set
        "triggered_by_kind" = left(nullif("triggered_by"->>'kind', ''), 32),
        "triggered_by_ref" = left(nullif("triggered_by"->>'ref', ''), 255)
      where jsonb_typeof("triggered_by") = 'object';
    `)
    this.addSql(`create index "process_instances_trigger_debounce_idx" on "process_instances" ("organization_id", "process_definition_id", "triggered_by_kind", "triggered_by_ref", "created_at" desc);`)

    // ── agent_eval_cases: honest sources — manual cases point at nothing, file cases carry their key ──
    this.addSql(`alter table "agent_eval_cases" alter column "source_id" drop not null, add column "external_key" varchar(200) null;`)
    this.addSql(`
      update "agent_eval_cases" as "eval_case" set "source_type" = 'manual', "source_id" = null
      where "eval_case"."source_type" = 'golden_run'
        and not exists (
          select 1 from "agent_runs" as "run"
          where "run"."id" = "eval_case"."source_id"
            and "run"."tenant_id" = "eval_case"."tenant_id"
            and "run"."organization_id" = "eval_case"."organization_id"
        );
    `)
    this.addSql(`create index "agent_eval_cases_external_key_idx" on "agent_eval_cases" ("organization_id", "agent_definition_id", "external_key") where "external_key" is not null;`)

    // ── agent_proposals: who disposed (a user) and what disposed (a rule) are separate columns ──
    this.addSql(`alter table "agent_proposals" add column "disposition_by_user_id" uuid null, add column "disposition_rule" varchar(64) null;`)
    this.addSql(`
      update "agent_proposals" set
        "disposition_by_user_id" = case when "disposition_by" ~ ${UUID_PATTERN} then "disposition_by"::uuid end,
        "disposition_rule" = case when "disposition_by" like 'rule:%' then left(nullif(substr("disposition_by", 6), ''), 64) end
      where "disposition_by" is not null;
    `)
    this.addSql(`alter table "agent_proposals" drop column if exists "disposition_by";`)

    // ── agent_run_sessions: a TTL so a crashed runner's correlation row expires and is swept ──
    this.addSql(`alter table "agent_run_sessions" add column "expires_at" timestamptz null;`)
    this.addSql(`update "agent_run_sessions" set "expires_at" = "created_at" + interval '120 minutes' where "expires_at" is null;`)
    this.addSql(`create index "agent_run_sessions_expires_at_idx" on "agent_run_sessions" ("expires_at") where "expires_at" is not null;`)

    // ── agent_eval_case_runs, agent_run_artifacts: both are updated in place, so they carry updated_at ──
    this.addSql(`alter table "agent_eval_case_runs" add column "updated_at" timestamptz not null default now();`)
    this.addSql(`update "agent_eval_case_runs" set "updated_at" = "created_at";`)
    this.addSql(`alter table "agent_eval_case_runs" alter column "updated_at" drop default;`)
    this.addSql(`alter table "agent_run_artifacts" add column "updated_at" timestamptz not null default now();`)
    this.addSql(`update "agent_run_artifacts" set "updated_at" = coalesce("deleted_at", "created_at");`)
    this.addSql(`alter table "agent_run_artifacts" alter column "updated_at" drop default;`)
  }

  override down(): void {
    this.addSql(`alter table "agent_run_artifacts" drop column if exists "updated_at";`)
    this.addSql(`alter table "agent_eval_case_runs" drop column if exists "updated_at";`)
    this.addSql(`drop index if exists "agent_run_sessions_expires_at_idx";`)
    this.addSql(`alter table "agent_run_sessions" drop column if exists "expires_at";`)
    this.addSql(`alter table "agent_proposals" add column if not exists "disposition_by" varchar(100) null;`)
    this.addSql(`update "agent_proposals" set "disposition_by" = coalesce("disposition_by_user_id"::text, 'rule:' || "disposition_rule");`)
    this.addSql(`alter table "agent_proposals" drop column if exists "disposition_by_user_id", drop column if exists "disposition_rule";`)
    this.addSql(`drop index if exists "agent_eval_cases_external_key_idx";`)
    this.addSql(`update "agent_eval_cases" set "source_type" = 'golden_run', "source_id" = gen_random_uuid() where "source_type" = 'manual';`)
    this.addSql(`update "agent_eval_cases" set "source_id" = gen_random_uuid() where "source_id" is null;`)
    this.addSql(`alter table "agent_eval_cases" drop column if exists "external_key", alter column "source_id" set not null;`)
    this.addSql(`drop index if exists "process_instances_trigger_debounce_idx";`)
    this.addSql(`alter table "process_instances" drop column if exists "triggered_by_kind", drop column if exists "triggered_by_ref";`)
    this.addSql(`
      update "process_instances" set "subject_facets" = coalesce("subject_facets", '{}'::jsonb)
        || jsonb_strip_nulls(jsonb_build_object(
          'docsRequested', case when "docs_requested" then true end,
          'questionOpen', case when "question_open" then true end
        ))
      where "docs_requested" or "question_open";
    `)
    this.addSql(`alter table "process_instances" drop column if exists "docs_requested", drop column if exists "question_open";`)
    this.addSql(`alter table "process_definitions" drop column if exists "workflow_mode";`)
    this.addSql(`alter table "agent_runs" add column if not exists "context_routing" jsonb null, add column if not exists "human_confirmed_at" timestamptz null;`)
    this.addSql(`alter table "process_instances" add column if not exists "assignee_user_id" uuid null, add column if not exists "team_id" uuid null;`)
    this.addSql(`alter table "process_definitions" add column if not exists "outcome_schema" jsonb null, add column if not exists "ui_metadata" jsonb null;`)
  }
}
