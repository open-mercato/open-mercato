import { Migration } from '@mikro-orm/migrations'

export class Migration20261230180000_agent_definition_attachments extends Migration {
  override name = 'Migration20261230180000_agent_definition_attachments'

  override up(): void {
    this.addSql(`alter table "agent_definitions" add column if not exists "accepted_media_types" jsonb null;`)
    this.addSql(`alter table "agent_definitions" add column if not exists "attachment_limits" jsonb null;`)
  }

  override down(): void {
    this.addSql(`alter table "agent_definitions" drop column if exists "attachment_limits";`)
    this.addSql(`alter table "agent_definitions" drop column if exists "accepted_media_types";`)
  }
}
