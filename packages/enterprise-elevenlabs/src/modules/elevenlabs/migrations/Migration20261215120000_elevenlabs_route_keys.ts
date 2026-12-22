import { Migration } from '@mikro-orm/migrations';

export class Migration20261215120000_elevenlabs_route_keys extends Migration {

  override name = 'Migration20261215120000';

  override up(): void | Promise<void> {
    this.addSql(`create table "elevenlabs_webhook_route_keys" ("id" uuid not null default gen_random_uuid(), "route_key" text not null, "tenant_id" uuid not null, "organization_id" uuid not null, "created_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`alter table "elevenlabs_webhook_route_keys" add constraint "elevenlabs_webhook_route_keys_route_key_unique" unique ("route_key");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "elevenlabs_webhook_route_keys" cascade;`);
  }

}
