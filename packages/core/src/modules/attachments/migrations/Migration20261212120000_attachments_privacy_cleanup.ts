import { Migration } from '@mikro-orm/migrations'

export class Migration20261212120000_attachments_privacy_cleanup extends Migration {
  override up(): void {
    this.addSql(`create table "attachment_privacy_cleanups" (
      "id" uuid not null,
      "indexed_section_ids" jsonb not null,
      "organization_id" uuid null,
      "partition_code" text not null,
      "storage_path" text null,
      "tenant_id" uuid not null,
      constraint "attachment_privacy_cleanups_pkey" primary key ("id")
    );`)
  }
}
