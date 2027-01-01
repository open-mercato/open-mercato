import { Migration } from '@mikro-orm/migrations';

export class Migration20261211114024_access_scope_fixtures extends Migration {

  override name = 'Migration20261211114024';

  override up(): void | Promise<void> {
    this.addSql(`create table "access_scope_fixture_product_suppliers" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "product_id" uuid not null, "supplier_code" text not null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "access_scope_fixture_product_suppliers_product_idx" on "access_scope_fixture_product_suppliers" ("tenant_id", "product_id");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "access_scope_fixture_product_suppliers" cascade;`);
  }

}
