import { Migration } from '@mikro-orm/migrations';

export class Migration20261226220000_workflows extends Migration {

  override up(): void | Promise<void> {
    this.addSql(`alter table "user_tasks" add column "reminders_sent" jsonb null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "user_tasks" drop column "reminders_sent";`);
  }

}
