import { Migration } from '@mikro-orm/migrations';

export class Migration20261203120839_sales extends Migration {

  override name = 'Migration20261203120839';

  override up(): void | Promise<void> {
    this.addSql(`alter table "sales_quotes" add "sent_to_email_hash" text null;`);
    this.addSql(`create index "sales_quotes_sent_to_email_hash_idx" on "sales_quotes" ("tenant_id", "organization_id", "customer_entity_id", "sent_to_email_hash");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index "sales_quotes_sent_to_email_hash_idx";`);
    this.addSql(`alter table "sales_quotes" drop column "sent_to_email_hash";`);
  }

}
