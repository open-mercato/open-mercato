import { Migration } from '@mikro-orm/migrations'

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
  }

  override down(): void {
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
