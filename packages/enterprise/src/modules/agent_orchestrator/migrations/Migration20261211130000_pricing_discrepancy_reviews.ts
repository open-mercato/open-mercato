import { Migration } from '@mikro-orm/migrations';

export class Migration20261211130000_pricing_discrepancy_reviews extends Migration {

  override name = 'Migration20261211130000';

  override up(): void | Promise<void> {
    this.addSql(`create table "agent_pricing_discrepancy_reviews" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "discrepancy_id" uuid not null, "status" varchar(20) not null, "resolved_by" uuid null, "resolved_at" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "agent_pricing_discrepancy_reviews_scope_idx" on "agent_pricing_discrepancy_reviews" ("tenant_id", "organization_id");`);
    this.addSql(`alter table "agent_pricing_discrepancy_reviews" add constraint "agent_pricing_discrepancy_reviews_key_uq" unique ("tenant_id", "organization_id", "discrepancy_id");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "agent_pricing_discrepancy_reviews" cascade;`);
  }

}
