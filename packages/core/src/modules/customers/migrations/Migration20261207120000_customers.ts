import { Migration } from '@mikro-orm/migrations'

export class Migration20261207120000_customers extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    this.addSql('alter table "customer_deals" add column if not exists "deal_type" text null;')
    this.addSql('drop index concurrently if exists "customer_deals_type_idx";')
    this.addSql('create index concurrently "customer_deals_type_idx" on "customer_deals" ("tenant_id", "organization_id", "deal_type", "id") where "deleted_at" is null;')
  }

  override down(): void {
    this.addSql('drop index concurrently if exists "customer_deals_type_idx";')
  }
}
