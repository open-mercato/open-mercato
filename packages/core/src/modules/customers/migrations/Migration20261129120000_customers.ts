import { Migration } from '@mikro-orm/migrations';

export class Migration20261129120000_customers extends Migration {

  override name = 'Migration20261129120000_customers';

  override up(): void | Promise<void> {
    this.addSql(`alter table "customer_companies" add "parent_company_id" uuid null;`);
    this.addSql(`alter table "customer_companies" add constraint "customer_companies_parent_company_id_foreign" foreign key ("parent_company_id") references "customer_entities" ("id") on update cascade on delete restrict;`);
    this.addSql(`create index "customer_companies_parent_company_idx" on "customer_companies" ("parent_company_id", "tenant_id", "organization_id");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "customer_companies" drop constraint if exists "customer_companies_parent_company_id_foreign";`);
    this.addSql(`drop index if exists "customer_companies_parent_company_idx";`);
    this.addSql(`alter table "customer_companies" drop column "parent_company_id";`);
  }

}
