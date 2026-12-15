import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261215121827_customers extends Migration {
  override name = 'Migration20261215121827_customers'

  override up(): void {
    this.addSql(`create table if not exists "customer_company_identifiers" (
      "id" uuid not null default gen_random_uuid(),
      "tenant_id" uuid not null,
      "organization_id" uuid not null,
      "company_entity_id" uuid not null,
      "category" text not null,
      "type" varchar(64) not null,
      "country" varchar(2) null,
      "value" text not null,
      "raw_value" text not null,
      "value_hash" text null,
      "normalization_version" int not null,
      "is_primary" boolean not null default false,
      "verified_at" timestamptz null,
      "verification_source" text null,
      "created_at" timestamptz not null,
      "updated_at" timestamptz not null,
      "deleted_at" timestamptz null,
      primary key ("id"),
      constraint "customer_company_identifiers_company_entity_id_foreign" foreign key ("company_entity_id") references "customer_entities" ("id") on update cascade on delete restrict,
      constraint "customer_company_identifiers_hash_chk" check ("value_hash" is null or "value_hash" like 'v2:%'),
      constraint "customer_company_identifiers_country_chk" check ("country" is not null or ("category" = 'tax' and "type" = 'generic_tax')),
      constraint "customer_company_identifiers_category_chk" check ("category" = 'tax' or ("category" = 'registration' and not "is_primary"))
    );`)
    this.addSql(`create unique index if not exists "customer_company_identifiers_primary_unique"
      on "customer_company_identifiers" ("tenant_id", "organization_id", "company_entity_id")
      where "deleted_at" is null and "is_primary";`)
    this.addSql(`create unique index if not exists "customer_company_identifiers_active_unique"
      on "customer_company_identifiers" ("tenant_id", "organization_id", "category", "type", "country", "value_hash", "company_entity_id")
      nulls not distinct where "deleted_at" is null and "value_hash" is not null;`)
    this.addSql(`create index if not exists "customer_company_identifiers_company_idx"
      on "customer_company_identifiers" ("tenant_id", "organization_id", "company_entity_id", "deleted_at", "id");`)
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'customers:customer_company_identifier',
      fields: [{ field: 'value' }, { field: 'raw_value' }],
    }))
  }

  override down(): void {}
}
