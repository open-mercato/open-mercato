import { Migration } from '@mikro-orm/migrations';

export class Migration20260805210824_dashboards extends Migration {

  override up(): void | Promise<void> {
    this.addSql(`create table "dashboard_view_shares" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid null, "organization_id" uuid null, "owner_user_id" uuid not null, "preset_id" text not null, "recipient_user_id" uuid null, "recipient_role_id" uuid null, "is_default" boolean not null default false, "hidden_at" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz null, "deleted_at" timestamptz null, primary key ("id"));`);
  }

}
