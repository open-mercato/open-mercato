import { Migration } from '@mikro-orm/migrations'

export class Migration20261203120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table "reports_schedules" add column if not exists "run_as" text not null default 'recipient';`)
    this.addSql(`create index if not exists "reports_reports_scope_idx" on "reports_reports" ("tenant_id","organization_id");`)
    this.addSql(`create index if not exists "reports_dashboards_scope_idx" on "reports_dashboards" ("tenant_id","organization_id");`)
    this.addSql(`create index if not exists "reports_folder_shares_scope_idx" on "reports_folder_shares" ("tenant_id","organization_id");`)
    this.addSql(`create index if not exists "reports_schedules_scope_idx" on "reports_schedules" ("tenant_id","organization_id");`)
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "reports_schedules_scope_idx";`)
    this.addSql(`drop index if exists "reports_folder_shares_scope_idx";`)
    this.addSql(`drop index if exists "reports_dashboards_scope_idx";`)
    this.addSql(`drop index if exists "reports_reports_scope_idx";`)
    this.addSql(`alter table "reports_schedules" drop column if exists "run_as";`)
  }
}
