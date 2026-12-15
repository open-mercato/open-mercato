import { Migration } from '@mikro-orm/migrations'

export class Migration20261212120000 extends Migration {
  async up(): Promise<void> {
    this.addSql(`alter table "scheduled_job_occurrences" add column if not exists "trigger_source" text not null default 'scheduled';`)
    this.addSql(`alter table "scheduled_job_occurrences" add column if not exists "triggered_by_user_id" uuid null;`)
  }

  async down(): Promise<void> {
    this.addSql(`alter table "scheduled_job_occurrences" drop column if exists "triggered_by_user_id";`)
    this.addSql(`alter table "scheduled_job_occurrences" drop column if exists "trigger_source";`)
  }
}
