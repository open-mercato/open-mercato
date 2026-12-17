import { Migration } from '@mikro-orm/migrations'

/** Export files in attachments, dashboard PDF exports (spec 4 of the reports roadmap). */
export class Migration20261205120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table "reports_executions" add column if not exists "dashboard_id" uuid null, add column if not exists "format" text null;`)
    this.addSql(`alter table "reports_executions" alter column "report_id" drop not null;`)
    this.addSql(`create index if not exists "reports_executions_attachment_idx" on "reports_executions" ("result_attachment_id") where "result_attachment_id" is not null;`)
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "reports_executions_attachment_idx";`)
    this.addSql(`delete from "reports_executions" where "report_id" is null;`)
    this.addSql(`alter table "reports_executions" alter column "report_id" set not null;`)
    this.addSql(`alter table "reports_executions" drop column if exists "dashboard_id", drop column if exists "format";`)
  }
}
