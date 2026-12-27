import { Migration } from '@mikro-orm/migrations';

export class Migration20261226164118_notifications extends Migration {

  override name = 'Migration20261226164118';

  override up(): void | Promise<void> {
    this.addSql(`alter table "notifications" add "delivery_state" jsonb null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "notifications" drop column "delivery_state";`);
  }

}
