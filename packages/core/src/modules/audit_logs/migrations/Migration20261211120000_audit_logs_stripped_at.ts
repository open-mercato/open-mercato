import { Migration } from '@mikro-orm/migrations';

export class Migration20261211120000_audit_logs_stripped_at extends Migration {

  override name = 'Migration20261211120000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "action_logs" add column if not exists "stripped_at" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "action_logs" drop column if exists "stripped_at";`);
  }

}
