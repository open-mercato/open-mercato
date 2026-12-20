import { Migration } from '@mikro-orm/migrations';

export class Migration20261216091848_cart extends Migration {

  override name = 'Migration20261216091848';

  override up(): void | Promise<void> {
    this.addSql(`alter table "cart_lines" add "unit_price_override_amount" numeric null, add "unit_price_override_currency_code" text null, add "unit_price_override_currency_decimal_places" int null, add "unit_price_override_basis" text null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "cart_lines" drop column "unit_price_override_amount", drop column "unit_price_override_currency_code", drop column "unit_price_override_currency_decimal_places", drop column "unit_price_override_basis";`);
  }

}
