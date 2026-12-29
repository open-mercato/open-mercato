import { Migration } from '@mikro-orm/migrations';

export class Migration20261217095751_promotions extends Migration {

  override name = 'Migration20261217095751';

  override up(): void | Promise<void> {
    this.addSql(`create index "promotion_usages_order_idx" on "promotion_usages" ("order_id");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "promotion_usages_order_idx";`);
  }

}
