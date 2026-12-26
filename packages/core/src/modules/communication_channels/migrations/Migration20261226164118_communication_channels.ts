import { Migration } from '@mikro-orm/migrations';

export class Migration20261226164118_communication_channels extends Migration {

  override name = 'Migration20261226164118';

  override up(): void | Promise<void> {
    this.addSql(`alter table "system_email_deliveries" add "claimed_until" timestamptz null, add "next_attempt_at" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "system_email_deliveries" drop column "claimed_until", drop column "next_attempt_at";`);
  }

}
