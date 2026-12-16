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
  }

  override down(): void {
    this.addSql(`alter table "process_definitions" drop column if exists "workflow_mode";`)
    this.addSql(`alter table "agent_runs" add column if not exists "context_routing" jsonb null, add column if not exists "human_confirmed_at" timestamptz null;`)
    this.addSql(`alter table "process_instances" add column if not exists "assignee_user_id" uuid null, add column if not exists "team_id" uuid null;`)
    this.addSql(`alter table "process_definitions" add column if not exists "outcome_schema" jsonb null, add column if not exists "ui_metadata" jsonb null;`)
  }
}
