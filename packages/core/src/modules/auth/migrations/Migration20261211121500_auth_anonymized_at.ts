import { Migration } from '@mikro-orm/migrations';

export class Migration20261211121500_auth_anonymized_at extends Migration {

  override name = 'Migration20261211121500';

  override up(): void | Promise<void> {
    this.addSql(`alter table "users" add column if not exists "anonymized_at" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "users" drop column if exists "anonymized_at";`);
  }

}
