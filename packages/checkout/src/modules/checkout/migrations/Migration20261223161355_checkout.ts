import { Migration } from '@mikro-orm/migrations';

export class Migration20261223161355_checkout extends Migration {

  override name = 'Migration20261223161355';

  override up(): void | Promise<void> {
    this.addSql(`create table "checkout_link_cart_templates" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "link_id" uuid not null, "product_id" uuid null, "variant_id" uuid null, "name" text not null, "description" text null, "sku" text null, "quantity" int not null default 1, "unit_price_override_amount" numeric null, "unit_price_override_currency_code" text null, "unit_price_override_currency_decimal_places" int null, "currency_code" text not null, "image_url" text null, "is_quantity_editable" boolean not null default false, "sort_order" int not null default 0, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "checkout_link_cart_templates_link_id_sort_order_index" on "checkout_link_cart_templates" ("link_id", "sort_order");`);
    this.addSql(`create index "checkout_link_cart_templates_organization_id_tenan_dc460_index" on "checkout_link_cart_templates" ("organization_id", "tenant_id", "deleted_at");`);

    this.addSql(`alter table "checkout_links" add "sales_channel_id" uuid null, add "flat_rate_shipping_label" text null, add "flat_rate_shipping_amount" numeric null, add "flat_rate_shipping_tax_rate" numeric null, add "flat_rate_shipping_currency_code" text null, add "flat_rate_shipping_currency_decimal_places" int null;`);

    this.addSql(`alter table "checkout_link_templates" add "sales_channel_id" uuid null, add "flat_rate_shipping_amount" numeric null, add "flat_rate_shipping_currency_code" text null, add "flat_rate_shipping_currency_decimal_places" int null, add "flat_rate_shipping_label" text null, add "flat_rate_shipping_tax_rate" numeric null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "checkout_link_templates" drop column "sales_channel_id", drop column "flat_rate_shipping_amount", drop column "flat_rate_shipping_currency_code", drop column "flat_rate_shipping_currency_decimal_places", drop column "flat_rate_shipping_label", drop column "flat_rate_shipping_tax_rate";`);

    this.addSql(`alter table "checkout_links" drop column "sales_channel_id", drop column "flat_rate_shipping_label", drop column "flat_rate_shipping_amount", drop column "flat_rate_shipping_tax_rate", drop column "flat_rate_shipping_currency_code", drop column "flat_rate_shipping_currency_decimal_places";`);
  }

}
