import { Migration } from '@mikro-orm/migrations';

export class Migration20261215013000_customers_person_suppression_flags extends Migration {

  override name = 'Migration20261215013000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "customer_people" add column if not exists "do_not_contact" boolean not null default false;`);
    this.addSql(`alter table "customer_people" add column if not exists "do_not_email" boolean not null default false;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "customer_people" drop column if exists "do_not_email";`);
    this.addSql(`alter table "customer_people" drop column if exists "do_not_contact";`);
  }

}
