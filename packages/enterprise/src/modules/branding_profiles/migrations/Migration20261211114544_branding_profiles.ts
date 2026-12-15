import { Migration } from '@mikro-orm/migrations';

export class Migration20261211114544_branding_profiles extends Migration {

  override name = 'Migration20261211114544';

  override up(): void | Promise<void> {
    this.addSql(`create table "branding_logo_assets" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "mime_type" text not null, "content_base64" text not null, "sha256" text not null, "byte_size" int not null, "width" int null, "height" int null, "created_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "branding_logo_assets_tenant_created_idx" on "branding_logo_assets" ("tenant_id", "created_at");`);
    this.addSql(`create index "branding_logo_assets_tenant_idx" on "branding_logo_assets" ("tenant_id");`);

    this.addSql(`create table "branding_profiles" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "product_name" text null, "primary_color" text null, "accent_color" text null, "style" jsonb null, "logo_light_asset_id" uuid null, "logo_dark_asset_id" uuid null, "apply_to_login" boolean not null default true, "apply_to_portal" boolean not null default true, "is_active" boolean not null default true, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create unique index "branding_profiles_tenant_active_unique" on "branding_profiles" ("tenant_id") where deleted_at is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "branding_profiles" cascade;`);
    this.addSql(`drop table if exists "branding_logo_assets" cascade;`);
  }

}
