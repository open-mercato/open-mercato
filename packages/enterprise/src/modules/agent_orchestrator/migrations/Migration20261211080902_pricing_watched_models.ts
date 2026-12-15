import { Migration } from '@mikro-orm/migrations';

export class Migration20261211080902_pricing_watched_models extends Migration {

  override name = 'Migration20261211080902';

  override up(): void | Promise<void> {
    this.addSql(`create table "agent_pricing_watched_models" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "provider" varchar(64) not null, "model" varchar(256) not null, "created_by" uuid null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`alter table "agent_pricing_watched_models" add constraint "agent_pricing_watched_models_key_uq" unique ("tenant_id", "organization_id", "provider", "model");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "agent_pricing_watched_models" cascade;`);
  }

}
