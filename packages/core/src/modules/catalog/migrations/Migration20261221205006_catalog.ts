import { Migration } from '@mikro-orm/migrations';

export class Migration20261221205006_catalog extends Migration {

  override name = 'Migration20261221205006';

  override up(): void | Promise<void> {
    this.addSql(`drop index if exists "catalog_price_history_product_channel_idx";`);
    this.addSql(`create index "catalog_price_history_product_channel_idx" on "catalog_price_history_entries" ("tenant_id", "organization_id", "product_id", "channel_id", "price_kind_id", "currency_code", "recorded_at" desc) where "channel_id" is not null;`);

    this.addSql(`drop index if exists "catalog_price_history_variant_channel_idx";`);
    this.addSql(`create index "catalog_price_history_variant_channel_idx" on "catalog_price_history_entries" ("tenant_id", "organization_id", "variant_id", "channel_id", "price_kind_id", "currency_code", "recorded_at" desc) where "channel_id" is not null;`);

    this.addSql(`drop index if exists "catalog_price_history_offer_idx";`);
    this.addSql(`create index "catalog_price_history_offer_idx" on "catalog_price_history_entries" ("tenant_id", "organization_id", "offer_id", "price_kind_id", "currency_code", "recorded_at" desc) where "offer_id" is not null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "catalog_price_history_offer_idx";`);
    this.addSql(`create index "catalog_price_history_offer_idx" on "catalog_price_history_entries" ("tenant_id", "organization_id", "offer_id", "price_kind_id", "currency_code", "recorded_at" desc);`);

    this.addSql(`drop index if exists "catalog_price_history_variant_channel_idx";`);
    this.addSql(`create index "catalog_price_history_variant_channel_idx" on "catalog_price_history_entries" ("tenant_id", "organization_id", "variant_id", "channel_id", "price_kind_id", "currency_code", "recorded_at" desc);`);

    this.addSql(`drop index if exists "catalog_price_history_product_channel_idx";`);
    this.addSql(`create index "catalog_price_history_product_channel_idx" on "catalog_price_history_entries" ("tenant_id", "organization_id", "product_id", "channel_id", "price_kind_id", "currency_code", "recorded_at" desc);`);
  }

}
