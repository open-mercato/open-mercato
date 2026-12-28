import { Migration } from '@mikro-orm/migrations';

export class Migration20261222150136_checkout extends Migration {

  override name = 'Migration20261222150136';

  override up(): void | Promise<void> {
    this.addSql(`alter table "checkout_sessions" add "invalidation_reason" text null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "checkout_sessions" drop column "invalidation_reason";`);
  }

}
