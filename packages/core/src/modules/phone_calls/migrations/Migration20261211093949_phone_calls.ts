import { Migration } from '@mikro-orm/migrations';

export class Migration20261211093949_phone_calls extends Migration {

  override name = 'Migration20261211093949';

  override up(): void | Promise<void> {
    this.addSql(`create table "phone_call_transcript_versions" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "phone_call_id" uuid not null, "version" int not null, "source" text not null default 'provider', "provider_key" text not null, "language" text null, "segments" jsonb not null, "text" text not null, "segment_count" int not null, "content_hash" text not null, "metadata" jsonb null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "phone_call_transcript_versions_call_idx" on "phone_call_transcript_versions" ("phone_call_id");`);
    this.addSql(`create index "phone_call_transcript_versions_org_tenant_idx" on "phone_call_transcript_versions" ("organization_id", "tenant_id");`);
    this.addSql(`alter table "phone_call_transcript_versions" add constraint "phone_call_transcript_versions_call_version_uq" unique ("phone_call_id", "version");`);
  }

}
