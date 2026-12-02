import { Migration } from '@mikro-orm/migrations';
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill';

export class Migration20261202140000_channel_ms365 extends Migration {

  override name = 'Migration20261202140000_channel_ms365';

  override async up(): Promise<void> {
    this.addSql(`create table "channel_ms365_contact_imports" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "user_id" uuid not null, "channel_id" uuid not null, "progress_job_id" uuid null, "status" text not null default 'queued', "attempt_id" uuid null, "cancel_requested_at" timestamptz null, "item_count" int not null, "request_items" jsonb null, "result_items" jsonb null, "created_count" int not null default 0, "skipped_count" int not null default 0, "failed_count" int not null default 0, "error_code" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "completed_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "channel_ms365_contact_imports_user_idx" on "channel_ms365_contact_imports" ("tenant_id", "organization_id", "user_id", "created_at" desc);`);
    this.addSql(`create index "channel_ms365_contact_imports_retention_idx" on "channel_ms365_contact_imports" ("tenant_id", "organization_id", "status", "updated_at");`);
    this.addSql(`create unique index "channel_ms365_contact_imports_active_uq" on "channel_ms365_contact_imports" ("tenant_id", "organization_id", "user_id") where status in ('queued', 'running');`);
    this.addSql(`create index "channel_ms365_contact_imports_results_gin" on "channel_ms365_contact_imports" using gin ("result_items" jsonb_path_ops);`);

    this.addSql(`create table "channel_ms365_contact_import_links" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "user_id" uuid not null, "graph_contact_id" text not null, "state" text not null default 'pending', "person_entity_id" uuid null, "company_entity_id" uuid null, "import_id" uuid not null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`alter table "channel_ms365_contact_import_links" add constraint "channel_ms365_contact_import_links_contact_uq" unique ("tenant_id", "organization_id", "user_id", "graph_contact_id");`);
    this.addSql(`create index "channel_ms365_contact_import_links_person_idx" on "channel_ms365_contact_import_links" ("tenant_id", "organization_id", "person_entity_id");`);
    this.addSql(`create index "channel_ms365_contact_import_links_pending_idx" on "channel_ms365_contact_import_links" ("tenant_id", "organization_id", "updated_at") where state = 'pending';`);

    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'channel_ms365:ms365_contact_import',
      fields: [{ field: 'request_items' }],
    }));
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "channel_ms365_contact_import_links" cascade;`);
    this.addSql(`drop table if exists "channel_ms365_contact_imports" cascade;`);
  }

}
