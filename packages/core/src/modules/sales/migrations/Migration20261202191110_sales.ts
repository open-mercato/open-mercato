import { Migration } from '@mikro-orm/migrations';
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill';

export class Migration20261202191110_sales extends Migration {

  override name = 'Migration20261202191110';

  override up(): void | Promise<void> {
    this.addSql(`create table "sales_quote_customer_settings" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "tracking_mode" text not null default 'off', "retention_days" int not null default 180, "privacy_policy_url" text null, "portal_links_enabled" boolean not null default false, "last_purged_at" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), primary key ("id"));`);
    this.addSql(`alter table "sales_quote_customer_settings" add constraint "sales_quote_customer_settings_scope_unique" unique ("tenant_id", "organization_id");`);

    this.addSql(`create table "sales_quote_views" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "quote_id" uuid not null, "order_id" uuid null, "channel" text not null, "customer_user_id" uuid null, "viewer_label" text null, "viewer_person_entity_id" uuid null, "recording_mode" text not null, "secret_hash" text not null, "started_at" timestamptz not null, "last_pulse_at" timestamptz not null, "last_active_at" timestamptz not null, "active_seconds" int not null default 0, "tab_seconds" int not null default 0, "max_scroll_percent" smallint not null default 0, "printed_at" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "sales_quote_views_viewer_person_idx" on "sales_quote_views" ("tenant_id", "organization_id", "viewer_person_entity_id") where "viewer_person_entity_id" is not null;`);
    this.addSql(`create index "sales_quote_views_customer_user_idx" on "sales_quote_views" ("customer_user_id") where "customer_user_id" is not null;`);
    this.addSql(`create index "sales_quote_views_retention_idx" on "sales_quote_views" ("organization_id", "started_at");`);
    this.addSql(`create index "sales_quote_views_order_idx" on "sales_quote_views" ("tenant_id", "organization_id", "order_id") where "order_id" is not null;`);
    this.addSql(`create index "sales_quote_views_quote_started_idx" on "sales_quote_views" ("tenant_id", "organization_id", "quote_id", "started_at" desc);`);

    this.addSql(`create table "sales_quote_view_objections" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "quote_id" uuid not null, "channel" text not null, "customer_user_id" uuid null, "created_at" timestamptz not null default now(), primary key ("id"));`);
    this.addSql(`create index "sales_quote_view_objections_scope_idx" on "sales_quote_view_objections" ("tenant_id", "organization_id");`);
    this.addSql(`create index "sales_quote_view_objections_quote_channel_idx" on "sales_quote_view_objections" ("quote_id", "channel");`);
    this.addSql(`create unique index "sales_quote_view_objections_unique" on "sales_quote_view_objections" ("quote_id", "channel", coalesce("customer_user_id", '00000000-0000-0000-0000-000000000000'));`);

    this.addSql(`alter table "sales_quote_customer_settings" add constraint "sales_quote_customer_settings_retention_days_chk" check ("retention_days" between 30 and 1095);`);
    this.addSql(`alter table "sales_quote_customer_settings" add constraint "sales_quote_customer_settings_tracking_mode_chk" check ("tracking_mode" in ('off', 'notice', 'consent'));`);

    this.addSql(`alter table "sales_quote_views" add constraint "sales_quote_views_recording_mode_chk" check ("recording_mode" in ('consent', 'notice'));`);
    this.addSql(`alter table "sales_quote_views" add constraint "sales_quote_views_channel_chk" check ("channel" in ('public_link', 'portal'));`);

    this.addSql(`alter table "sales_quote_view_objections" add constraint "sales_quote_view_objections_channel_chk" check ("channel" in ('public_link', 'portal'));`);

    this.addSql(buildEncryptionMapBackfillSql({ entityId: 'sales:sales_quote_view', fields: [{ field: 'viewer_label' }] }));
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "sales_quote_view_objections" cascade;`);
    this.addSql(`drop table if exists "sales_quote_views" cascade;`);
    this.addSql(`drop table if exists "sales_quote_customer_settings" cascade;`);
  }

}
