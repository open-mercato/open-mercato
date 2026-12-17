import { Migration } from '@mikro-orm/migrations'

/** Schedules can deliver grouped reports with their Details rows (`exportDetails`). */
export class Migration20261211120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table "reports_schedules" add column if not exists "export_details" boolean not null default false;`)
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "reports_schedules" drop column if exists "export_details";`)
  }
}
