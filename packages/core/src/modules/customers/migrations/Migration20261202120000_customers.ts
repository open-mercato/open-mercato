import { Migration } from '@mikro-orm/migrations';

export class Migration20261202120000_customers extends Migration {

  override name = 'Migration20261202120000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "customer_settings" add "free_mail_domain_overrides" jsonb null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "customer_settings" drop column "free_mail_domain_overrides";`);
  }

}
