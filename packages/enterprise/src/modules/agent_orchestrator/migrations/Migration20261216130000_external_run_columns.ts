import { Migration } from '@mikro-orm/migrations';

export class Migration20261216130000_external_run_columns extends Migration {

  override name = 'Migration20261214120000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "agent_runs" add column "external_runner" varchar(100) null, add column "external_expires_at" timestamptz null, add column "external_claimed_at" timestamptz null;`);
    this.addSql(`create index "agent_runs_external_sweep_idx" on "agent_runs" ("status", "external_expires_at") where "external_runner" is not null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "agent_runs_external_sweep_idx";`);
    this.addSql(`alter table "agent_runs" drop column if exists "external_runner", drop column if exists "external_expires_at", drop column if exists "external_claimed_at";`);
  }

}
