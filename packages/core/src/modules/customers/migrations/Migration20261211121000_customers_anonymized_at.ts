import { Migration } from '@mikro-orm/migrations';

export class Migration20261211121000_customers_anonymized_at extends Migration {

  override name = 'Migration20261211121000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "customer_entities" add column if not exists "anonymized_at" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "customer_entities" drop column if exists "anonymized_at";`);
  }

}
