import { Migration } from '@mikro-orm/migrations'

// The opt-in document creation key (checkout spec §7.2 "Document creation key"). The
// ledger is a new, empty table: existing orders and quotes carry no key, so there is no
// data migration and no backfill. Every statement is idempotent.
export class Migration20261217121758_sales_document_creation_keys extends Migration {
  override up(): void | Promise<void> {
    this.addSql(
      `create table if not exists "sales_document_creation_keys" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "creation_key" text not null, "document_kind" text not null, "document_id" uuid null, "state" text not null, "created_at" timestamptz not null, "updated_at" timestamptz not null, constraint "sales_document_creation_keys_pkey" primary key ("id"), constraint "sales_document_creation_keys_scope_key_unique" unique ("tenant_id", "organization_id", "creation_key"));`,
    )
    this.addSql(
      `create unique index if not exists "sales_document_creation_keys_document_unique" on "sales_document_creation_keys" ("document_kind", "document_id") where "document_id" is not null;`,
    )
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "sales_document_creation_keys";`)
  }
}
