import { Migration } from '@mikro-orm/migrations';

export class Migration20261222104019_cart extends Migration {

  override name = 'Migration20261222104019';

  override up(): void | Promise<void> {
    this.addSql(`alter table "carts" add "awaiting_approval_since" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "carts" drop column "awaiting_approval_since";`);
  }

}
