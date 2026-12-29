import { Migration } from '@mikro-orm/migrations';

export class Migration20261216140000_elevenlabs_provisioning_fence extends Migration {

  override name = 'Migration20261216140000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "elevenlabs_agent_bindings" add column "pending_tool_removals" jsonb not null default '[]'::jsonb, add column "provisioning_started_at" timestamptz null;`);
    this.addSql(`alter table "elevenlabs_agent_bindings" alter column "pending_tool_removals" drop default;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "elevenlabs_agent_bindings" drop column "pending_tool_removals", drop column "provisioning_started_at";`);
  }

}
