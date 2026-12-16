import { Migration } from '@mikro-orm/migrations';

export class Migration20261211122000_customer_accounts_anonymized_at extends Migration {

  override name = 'Migration20261211122000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "customer_users" add column if not exists "anonymized_at" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "customer_users" drop column if exists "anonymized_at";`);
  }

}
