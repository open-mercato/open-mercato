import { Migration } from '@mikro-orm/migrations'

export class Migration20261214120000_onboarding_existing_account_notices extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `create table if not exists "onboarding_existing_account_notices" ("id" uuid not null default gen_random_uuid(), "email_hash" text not null, "last_notice_sent_at" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz null, constraint "onboarding_existing_account_notices_pkey" primary key ("id"));`,
    )
    this.addSql(
      `alter table "onboarding_existing_account_notices" add constraint "onboarding_existing_account_notices_email_hash_unique" unique ("email_hash");`,
    )
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "onboarding_existing_account_notices" cascade;`)
  }
}
