import { Migration } from '@mikro-orm/migrations';

export class Migration20261215143336_agent_orchestrator extends Migration {

  override name = 'Migration20261215143336';

  override up(): void | Promise<void> {
    this.addSql(`create table "agent_run_reviews" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "agent_run_id" uuid not null, "disposition" varchar(30) not null, "note" text null, "reviewed_by" uuid not null, "reviewed_at" timestamptz not null, "created_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "agent_run_reviews_tenant_org_idx" on "agent_run_reviews" ("tenant_id", "organization_id");`);
    this.addSql(`alter table "agent_run_reviews" add constraint "agent_run_reviews_run_uq" unique ("tenant_id", "organization_id", "agent_run_id");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "agent_run_reviews" cascade;`);
  }

}
