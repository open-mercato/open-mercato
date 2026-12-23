import { Migration } from '@mikro-orm/migrations';

export class Migration20261207155000_backups extends Migration {

  override name = 'Migration20261207155000';

  override up(): void | Promise<void> {
    this.addSql(`create table "backup_runs" ("id" uuid not null default gen_random_uuid(), "status" text not null, "trigger" text not null, "schedule_id" uuid null, "triggered_by_user_id" uuid null, "label" text null, "progress_job_id" uuid null, "engine_backup_id" uuid null, "started_at" timestamptz null, "finished_at" timestamptz null, "size_bytes" bigint null, "chunk_count" int null, "manifest_sha256" text null, "recipient_set_fingerprint" text null, "consistency" text null, "engine_version" text null, "storage_prefix" text null, "progress" jsonb null, "last_heartbeat_at" timestamptz null, "resumable" boolean not null default false, "verify_status" text not null default 'none', "verified_at" timestamptz null, "retention_expires_at" timestamptz null, "error_code" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "backup_runs_status_created_idx" on "backup_runs" ("status", "created_at");`);
    this.addSql(`create index "backup_runs_retention_completed_idx" on "backup_runs" ("retention_expires_at") where "status" = 'completed';`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "backup_runs" cascade;`);
  }

}
