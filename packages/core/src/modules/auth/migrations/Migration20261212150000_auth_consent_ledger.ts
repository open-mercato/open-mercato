import { Migration } from '@mikro-orm/migrations'

export class Migration20261212150000_auth_consent_ledger extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `alter table "user_consents" add column if not exists "document_id" uuid null, add column if not exists "document_kind" text null, add column if not exists "document_version" int null, add column if not exists "document_content_hash" text null;`,
    )

    this.addSql(
      `create table "consent_subjects" ("id" uuid not null default gen_random_uuid(), "user_id" uuid not null, "tenant_id" uuid null, "subject_salt" text not null, "created_at" timestamptz not null, constraint "consent_subjects_pkey" primary key ("id"));`,
    )
    this.addSql(
      `create unique index "consent_subjects_user_tenant_unique" on "consent_subjects" ("user_id", "tenant_id") where "tenant_id" is not null;`,
    )
    this.addSql(
      `create unique index "consent_subjects_user_null_tenant_unique" on "consent_subjects" ("user_id") where "tenant_id" is null;`,
    )

    this.addSql(
      `create table "consent_events" ("id" uuid not null default gen_random_uuid(), "subject_ref" text not null, "tenant_id" uuid null, "organization_id" uuid null, "consent_type" text not null, "action" text not null, "occurred_at" timestamptz not null, "source" text null, "ip_address" text null, "document_id" uuid null, "document_kind" text null, "document_version" int null, "document_content_hash" text null, "idempotency_key" text not null, "integrity_hash" text not null, "anonymized_at" timestamptz null, "created_at" timestamptz not null, constraint "consent_events_pkey" primary key ("id"));`,
    )
    this.addSql(
      `create index "consent_events_subject_lookup_idx" on "consent_events" ("subject_ref", "tenant_id", "consent_type", "occurred_at");`,
    )
    this.addSql(
      `create unique index "consent_events_idempotency_tenant_unique" on "consent_events" ("subject_ref", "tenant_id", "idempotency_key") where "tenant_id" is not null;`,
    )
    this.addSql(
      `create unique index "consent_events_idempotency_null_tenant_unique" on "consent_events" ("subject_ref", "idempotency_key") where "tenant_id" is null;`,
    )
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "consent_events" cascade;`)
    this.addSql(`drop table if exists "consent_subjects" cascade;`)
    this.addSql(
      `alter table "user_consents" drop column if exists "document_id", drop column if exists "document_kind", drop column if exists "document_version", drop column if exists "document_content_hash";`,
    )
  }
}
