import { Migration } from '@mikro-orm/migrations'

export class Migration20261212151000_onboarding_terms_snapshot extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `alter table "onboarding_requests" add column if not exists "terms_document_id" uuid null, add column if not exists "terms_document_version" int null, add column if not exists "terms_document_content_hash" text null;`,
    )
  }

  override async down(): Promise<void> {
    this.addSql(
      `alter table "onboarding_requests" drop column if exists "terms_document_id", drop column if exists "terms_document_version", drop column if exists "terms_document_content_hash";`,
    )
  }
}
