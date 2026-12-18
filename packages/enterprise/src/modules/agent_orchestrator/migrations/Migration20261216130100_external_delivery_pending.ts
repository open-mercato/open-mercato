import { Migration } from '@mikro-orm/migrations';

export class Migration20261216130100_external_delivery_pending extends Migration {

  override name = 'Migration20261215090000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "agent_runs" add column "external_delivery_pending" boolean not null default false;`);
    this.addSql(`create index "agent_runs_external_delivery_idx" on "agent_runs" ("updated_at") where "external_delivery_pending" = true;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "agent_runs_external_delivery_idx";`);
    this.addSql(`alter table "agent_runs" drop column if exists "external_delivery_pending";`);
  }

}
