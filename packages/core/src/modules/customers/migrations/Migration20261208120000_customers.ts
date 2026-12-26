import { Migration } from '@mikro-orm/migrations';
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill';

export class Migration20261208120000_customers extends Migration {

  override name = 'Migration20261208120000_customers';

  override up(): void {
    this.addSql(`create table "customer_contact_points" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "entity_id" uuid not null, "kind" text not null, "type" text null, "value" text not null, "normalized_value" text null, "normalization_state" text not null default 'valid', "is_primary" boolean not null default false, "delivery_status" text not null default 'unknown', "delivery_status_at" timestamptz null, "delivery_source" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "customer_contact_points_entity_all_idx" on "customer_contact_points" ("entity_id", "kind", "deleted_at");`);
    this.addSql(`create unique index "customer_contact_points_primary_uniq" on "customer_contact_points" ("tenant_id", "organization_id", "entity_id", "kind") where "deleted_at" is null and "is_primary";`);
    this.addSql(`create index "customer_contact_points_entity_idx" on "customer_contact_points" ("tenant_id", "organization_id", "entity_id", "kind") where "deleted_at" is null;`);
    this.addSql(`alter table "customer_contact_points" add constraint "customer_contact_points_entity_id_foreign" foreign key ("entity_id") references "customer_entities" ("id") on update cascade on delete restrict;`);
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'customers:customer_contact_point',
      fields: [{ field: 'value' }, { field: 'normalized_value' }, { field: 'delivery_source' }],
    }));
  }

  override async down(): Promise<void> {
    const [table] = await this.execute("select to_regclass('public.customer_contact_points')");
    if (table.to_regclass === null) return;

    await this.execute('lock table "customer_contact_points" in access exclusive mode');
    const [row] = await this.execute('select count(*)::int as count from "customer_contact_points"');
    if (row.count > 0) {
      throw new Error(`[internal] customer_contact_points holds ${row.count} ${row.count === 1 ? 'row' : 'rows'}. Roll back the application only and keep the table.`);
    }

    this.addSql('drop table if exists "customer_contact_points" restrict;');
  }

}
