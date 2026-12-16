import { Migration } from '@mikro-orm/migrations'

export class Migration20261216120000_agent_orchestrator_entity_hygiene extends Migration {
  override name = 'Migration20261216120000_agent_orchestrator_entity_hygiene'

  override up(): void {
    // ── process_definitions: drop never-read presentation/outcome stand-ins ──
    this.addSql(`alter table "process_definitions" drop column if exists "outcome_schema", drop column if exists "ui_metadata";`)
  }

  override down(): void {
    this.addSql(`alter table "process_definitions" add column if not exists "outcome_schema" jsonb null, add column if not exists "ui_metadata" jsonb null;`)
  }
}
