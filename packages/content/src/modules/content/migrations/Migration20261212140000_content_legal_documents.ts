import { Migration } from '@mikro-orm/migrations'

export class Migration20261212140000_content_legal_documents extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      create table "legal_documents" (
        "id" uuid not null default gen_random_uuid(),
        "tenant_id" uuid null,
        "organization_id" uuid null,
        "kind" text not null,
        "version" int not null,
        "status" text not null default 'draft',
        "locales" jsonb not null,
        "published_locales" jsonb null,
        "content_hash" text null,
        "effective_at" timestamptz null,
        "published_at" timestamptz null,
        "created_at" timestamptz not null,
        "updated_at" timestamptz not null,
        "deleted_at" timestamptz null,
        constraint "legal_documents_pkey" primary key ("id")
      );
    `)
    this.addSql(`
      create unique index "legal_documents_tenant_kind_version_unique"
      on "legal_documents" ("tenant_id", "kind", "version")
      where "tenant_id" is not null and "deleted_at" is null;
    `)
    this.addSql(`
      create unique index "legal_documents_instance_kind_version_unique"
      on "legal_documents" ("kind", "version")
      where "tenant_id" is null and "deleted_at" is null;
    `)
    this.addSql(`
      create index "legal_documents_scope_kind_status_effective_idx"
      on "legal_documents" ("tenant_id", "kind", "status", "effective_at");
    `)

    this.addSql(`
      create table "legal_document_domains" (
        "id" uuid not null default gen_random_uuid(),
        "hostname" text not null,
        "tenant_id" uuid not null,
        "created_at" timestamptz not null,
        "updated_at" timestamptz not null,
        "deleted_at" timestamptz null,
        constraint "legal_document_domains_pkey" primary key ("id")
      );
    `)
    this.addSql(`
      create unique index "legal_document_domains_hostname_unique"
      on "legal_document_domains" ("hostname")
      where "deleted_at" is null;
    `)
    this.addSql(`
      create index "legal_document_domains_tenant_idx"
      on "legal_document_domains" ("tenant_id");
    `)
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "legal_document_domains" cascade;`)
    this.addSql(`drop table if exists "legal_documents" cascade;`)
  }
}
