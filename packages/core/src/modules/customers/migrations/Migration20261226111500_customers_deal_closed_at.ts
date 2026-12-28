import { Migration } from '@mikro-orm/migrations'

export class Migration20261226111500_customers_deal_closed_at extends Migration {
  override name = 'Migration20261226111500_customers_deal_closed_at'

  override up(): void {
    this.addSql('alter table "customer_deals" add column if not exists "closed_at" timestamptz(6) null;')
    this.addSql('create index if not exists "customer_deals_closed_at_idx" on "customer_deals" ("tenant_id", "organization_id", "closed_at") where "deleted_at" is null and "closed_at" is not null;')
  }

  override down(): void {}
}
