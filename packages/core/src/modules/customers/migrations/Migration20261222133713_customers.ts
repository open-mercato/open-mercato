import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261222133713_customers extends Migration {
  override name = 'Migration20261222133713_customers'

  override up(): void {
    this.addSql(`alter table "customer_deals"
      add column if not exists "value_mode" text not null default 'manual',
      add column if not exists "calculated_value_amount" numeric null,
      add column if not exists "calculated_value_currency_code" text null,
      add column if not exists "calculated_value_currency_decimal_places" int null;`)
    this.addSql(`create table if not exists "customer_deal_line_items" (
      "id" uuid not null default gen_random_uuid(),
      "tenant_id" uuid not null,
      "organization_id" uuid not null,
      "deal_id" uuid not null,
      "source" text null,
      "product_id" uuid null,
      "variant_id" uuid null,
      "name" text not null,
      "sku" varchar(100) null,
      "quantity" numeric(18,4) not null,
      "unit_price_amount" numeric not null,
      "unit_price_currency_code" text not null,
      "unit_price_currency_decimal_places" int not null,
      "discount_type" text not null default 'none',
      "discount_percent" numeric(7,4) null,
      "discount_amount" numeric null,
      "discount_currency_code" text null,
      "discount_currency_decimal_places" int null,
      "line_total_amount" numeric not null,
      "line_total_currency_code" text not null,
      "line_total_currency_decimal_places" int not null,
      "position" int not null,
      "created_at" timestamptz not null,
      "updated_at" timestamptz not null,
      "deleted_at" timestamptz null,
      primary key ("id"),
      constraint "customer_deal_line_items_deal_id_foreign" foreign key ("deal_id") references "customer_deals" ("id") on update cascade on delete restrict,
      constraint "customer_deal_line_items_discount_chk" check (("discount_type" = 'none' and "discount_percent" is null and "discount_amount" is null) or ("discount_type" = 'percent' and "discount_percent" is not null and "discount_amount" is null) or ("discount_type" = 'fixed' and "discount_percent" is null and "discount_amount" is not null))
    );`)
    this.addSql(`create index if not exists "customer_deal_line_items_deal_idx"
      on "customer_deal_line_items" ("tenant_id", "organization_id", "deal_id", "deleted_at", "position", "id");`)
    this.addSql(`create table if not exists "customer_deal_line_create_receipts" (
      "id" uuid not null default gen_random_uuid(),
      "tenant_id" uuid not null,
      "organization_id" uuid not null,
      "deal_id" uuid not null,
      "client_mutation_id" uuid not null,
      "request" jsonb not null,
      "response" jsonb not null,
      "created_at" timestamptz not null,
      "updated_at" timestamptz not null,
      primary key ("id"),
      constraint "customer_deal_line_create_receipts_key_uq" unique ("tenant_id", "organization_id", "deal_id", "client_mutation_id"),
      constraint "customer_deal_line_create_receipts_deal_id_foreign" foreign key ("deal_id") references "customer_deals" ("id") on update cascade on delete restrict
    );`)
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'customers:customer_deal_line_item',
      fields: [{ field: 'name' }],
    }))
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'customers:customer_deal_line_create_receipt',
      fields: [{ field: 'request' }, { field: 'response' }],
    }))
  }

  override down(): void {}
}
