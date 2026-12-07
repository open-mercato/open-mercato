import { Migration } from '@mikro-orm/migrations';

export class Migration20261205120000_customers extends Migration {

  override name = 'Migration20261205120000_customers';

  override up(): void | Promise<void> {
    this.addSql(`create table "customer_company_relationship_types" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "company_entity_id" uuid not null, "relationship_type" text not null, "created_at" timestamptz(6) not null default now(), constraint "customer_company_relationship_types_pkey" primary key ("id"));`);
    this.addSql(`create index "customer_company_relationship_types_scope_value_idx" on "customer_company_relationship_types" ("tenant_id", "organization_id", "relationship_type");`);
    this.addSql(`alter table "customer_company_relationship_types" add constraint "customer_company_relationship_types_company_value_uq" unique ("company_entity_id", "relationship_type");`);
    this.addSql(`alter table "customer_company_relationship_types" add constraint "customer_company_relationship_types_company_entity_id_foreign" foreign key ("company_entity_id") references "customer_entities" ("id") on update cascade on delete cascade;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "customer_company_relationship_types";`);
  }

}
