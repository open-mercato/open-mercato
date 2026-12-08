import { Migration } from '@mikro-orm/migrations';

export class Migration20261203120840_sales_quotes_sent_to_email_hash_idx extends Migration {

  override isTransactional(): boolean {
    return false;
  }

  override up(): void | Promise<void> {
    this.addSql(`drop index concurrently if exists "sales_quotes_sent_to_email_hash_idx";`);
    this.addSql(`create index concurrently "sales_quotes_sent_to_email_hash_idx" on "sales_quotes" ("tenant_id", "organization_id", "customer_entity_id", "sent_to_email_hash");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index concurrently if exists "sales_quotes_sent_to_email_hash_idx";`);
  }

}
