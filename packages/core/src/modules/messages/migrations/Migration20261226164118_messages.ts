import { Migration } from '@mikro-orm/migrations';

export class Migration20261226164118_messages extends Migration {

  override name = 'Migration20261226164118';

  override up(): void | Promise<void> {
    this.addSql(`alter table "message_recipients" add "email_claimed_at" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "message_recipients" drop column "email_claimed_at";`);
  }

}
