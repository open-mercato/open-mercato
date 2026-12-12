import { Migration } from '@mikro-orm/migrations'

export class Migration20261210120000_data_exit_origin extends Migration {
  override name = 'Migration20261210120000'

  override up(): void | Promise<void> {
    this.addSql(
      `alter table "data_exit_runs" add column if not exists "origin_key" text null, add column if not exists "origin_ref" jsonb null;`,
    )
    this.addSql(
      `create unique index if not exists "data_exit_runs_tenant_origin_key_unique" on "data_exit_runs" ("tenant_id", "origin_key") where "origin_key" is not null and "deleted_at" is null;`,
    )
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "data_exit_runs_tenant_origin_key_unique";`)
    this.addSql(`alter table "data_exit_runs" drop column if exists "origin_key", drop column if exists "origin_ref";`)
  }
}
