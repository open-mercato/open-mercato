import { Migration } from '@mikro-orm/migrations'

export class Migration20261228120000_agent_run_input_attachments extends Migration {
  override name = 'Migration20261228120000_agent_run_input_attachments'

  override up(): void {
    this.addSql(`alter table "agent_runs" add column if not exists "input_attachments" jsonb null;`)
  }

  override down(): void {
    this.addSql(`alter table "agent_runs" drop column if exists "input_attachments";`)
  }
}
