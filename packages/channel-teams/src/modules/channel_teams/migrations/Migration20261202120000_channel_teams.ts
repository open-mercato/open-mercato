import { Migration } from '@mikro-orm/migrations';

export class Migration20261202120000_channel_teams extends Migration {

  override up(): void | Promise<void> {
    this.addSql(`create table "channel_teams_notification_deliveries" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "notification_id" uuid not null, "notification_type_id" text not null, "user_id" uuid not null, "link_id" uuid not null, "status" text not null default 'pending', "attempts" int not null default 0, "last_error" text null, "next_retry_at" timestamptz null, "sent_at" timestamptz null, "activity_id" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "channel_teams_notification_deliveries_notification_idx" on "channel_teams_notification_deliveries" ("notification_id");`);
    this.addSql(`create index "channel_teams_notification_deliveries_tenant_status_idx" on "channel_teams_notification_deliveries" ("tenant_id", "status", "created_at");`);

    this.addSql(`create table "channel_teams_user_links" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "user_id" uuid null, "status" text not null default 'pending', "teams_tenant_id" text not null, "aad_object_id" text not null, "teams_user_id" text not null, "conversation_id" text not null, "service_url" text not null, "display_name" text null, "link_code_digest" text null, "link_code_expires_at" timestamptz null, "last_error" text null, "linked_at" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "channel_teams_user_links_code_digest_idx" on "channel_teams_user_links" ("link_code_digest");`);
    this.addSql(`create unique index "channel_teams_user_links_tenant_aad_unique" on "channel_teams_user_links" ("tenant_id", "aad_object_id") where "deleted_at" is null;`);
    this.addSql(`create unique index "channel_teams_user_links_tenant_user_unique" on "channel_teams_user_links" ("tenant_id", "user_id") where "deleted_at" is null and "user_id" is not null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "channel_teams_notification_deliveries" cascade;`);
    this.addSql(`drop table if exists "channel_teams_user_links" cascade;`);
  }

}
