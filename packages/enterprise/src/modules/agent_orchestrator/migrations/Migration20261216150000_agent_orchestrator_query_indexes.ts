import { Migration } from '@mikro-orm/migrations'

export class Migration20261216150000_agent_orchestrator_query_indexes extends Migration {
  override name = 'Migration20261216150000_agent_orchestrator_query_indexes'

  override up(): void {
    this.addSql(`create index "agent_runs_org_source_created_idx" on "agent_runs" ("organization_id", "source", "created_at") where "deleted_at" is null;`)
    this.addSql(`create index "agent_runs_parent_run_idx" on "agent_runs" ("parent_run_id", "organization_id") where "parent_run_id" is not null;`)
    this.addSql(`create index "agent_proposals_org_agent_source_created_idx" on "agent_proposals" ("organization_id", "agent_id", "source", "created_at") where "deleted_at" is null;`)
    this.addSql(`create index "agent_corrections_org_workflow_instance_idx" on "agent_corrections" ("organization_id", "workflow_instance_id");`)
  }

  override down(): void {
    this.addSql(`drop index if exists "agent_corrections_org_workflow_instance_idx";`)
    this.addSql(`drop index if exists "agent_proposals_org_agent_source_created_idx";`)
    this.addSql(`drop index if exists "agent_runs_parent_run_idx";`)
    this.addSql(`drop index if exists "agent_runs_org_source_created_idx";`)
  }
}
