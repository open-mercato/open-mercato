import { Migration } from '@mikro-orm/migrations';

export class Migration20261212123238_cart extends Migration {

  override name = 'Migration20261212123238';

  override up(): void | Promise<void> {
    this.addSql(`alter table "carts" add "lock_purpose" text null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "carts" drop column "lock_purpose";`);
  }

}
