import { Migration } from '@mikro-orm/migrations'

/** Dashboards v2: filters, run-as identity, auto-refresh (spec 5 of the reports roadmap). */
export class Migration20261206120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table "reports_dashboards" add column if not exists "filters_json" jsonb null, add column if not exists "run_as_mode" text not null default 'viewer', add column if not exists "run_as_user_id" uuid null, add column if not exists "allow_view_as" boolean not null default false, add column if not exists "refresh_interval_minutes" int null;`)
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "reports_dashboards" drop column if exists "filters_json", drop column if exists "run_as_mode", drop column if exists "run_as_user_id", drop column if exists "allow_view_as", drop column if exists "refresh_interval_minutes";`)
  }
}
