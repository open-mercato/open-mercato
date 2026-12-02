import { Migration } from '@mikro-orm/migrations';

export class Migration20261202190419_customers extends Migration {

  override name = 'Migration20261202190419';

  override up(): void | Promise<void> {
    this.addSql(`create table "customer_company_link_types" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "name" text not null, "normalized_name" text not null, "dependency_type" text not null, "parent_label" text null, "child_label" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create unique index "customer_company_link_types_name_uq" on "customer_company_link_types" ("organization_id", "tenant_id", "normalized_name") where "deleted_at" is null;`);
    this.addSql(`create index "customer_company_link_types_scope_idx" on "customer_company_link_types" ("organization_id", "tenant_id");`);

    this.addSql(`create table "customer_company_links" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "link_type_id" uuid not null, "dependency_type" text not null, "source_company_entity_id" uuid not null, "target_company_entity_id" uuid not null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create unique index "customer_company_links_single_parent_uq" on "customer_company_links" ("link_type_id", "target_company_entity_id") where "deleted_at" is null and "dependency_type" = 'parent_child';`);
    this.addSql(`create unique index "customer_company_links_pair_uq" on "customer_company_links" ("link_type_id", "source_company_entity_id", "target_company_entity_id") where "deleted_at" is null;`);
    this.addSql(`create index "customer_company_links_target_idx" on "customer_company_links" ("target_company_entity_id");`);
    this.addSql(`create index "customer_company_links_source_idx" on "customer_company_links" ("source_company_entity_id");`);
    this.addSql(`create index "customer_company_links_scope_idx" on "customer_company_links" ("organization_id", "tenant_id");`);

    this.addSql(`alter table "customer_company_links" add constraint "customer_company_links_link_type_id_foreign" foreign key ("link_type_id") references "customer_company_link_types" ("id") on delete restrict;`);
    this.addSql(`alter table "customer_company_links" add constraint "customer_company_links_source_company_entity_id_foreign" foreign key ("source_company_entity_id") references "customer_entities" ("id") on delete restrict;`);
    this.addSql(`alter table "customer_company_links" add constraint "customer_company_links_target_company_entity_id_foreign" foreign key ("target_company_entity_id") references "customer_entities" ("id") on delete restrict;`);
    this.addSql(`alter table "customer_company_links" add constraint "customer_company_links_equal_order_chk" check ("dependency_type" <> 'equal' OR "source_company_entity_id" < "target_company_entity_id");`);
    this.addSql(`alter table "customer_company_links" add constraint "customer_company_links_not_self_chk" check ("source_company_entity_id" <> "target_company_entity_id");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "customer_company_links" cascade;`);
    this.addSql(`drop table if exists "customer_company_link_types" cascade;`);
  }

}
