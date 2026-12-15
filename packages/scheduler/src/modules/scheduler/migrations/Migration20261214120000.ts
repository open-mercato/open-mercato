import { Migration } from '@mikro-orm/migrations'

export class Migration20261214120000 extends Migration {
  async up(): Promise<void> {
    this.addSql(`create table "scheduled_job_executions" (
      "id" uuid not null default gen_random_uuid(),
      "scheduled_job_id" uuid not null,
      "run_id" text not null,
      "tenant_id" uuid null,
      "organization_id" uuid null,
      "scope_type" text not null,
      "queue_job_id" text not null,
      "trigger_source" text not null,
      "triggered_by_user_id" uuid null,
      "started_at" timestamptz not null,
      "finished_at" timestamptz null,
      "attempts_made" int not null,
      "outcome" text null,
      "reason" text null,
      "retryable" boolean not null default false,
      "write_token" uuid not null,
      constraint "scheduled_job_executions_pkey" primary key ("id"),
      constraint "scheduled_job_executions_run_uniq" unique ("scheduled_job_id", "run_id")
    );`)
    this.addSql(`create index "scheduled_job_executions_history_idx" on "scheduled_job_executions" ("scheduled_job_id", "started_at", "run_id");`)
  }

  async down(): Promise<void> {
    this.addSql(`drop table "scheduled_job_executions";`)
  }
}
