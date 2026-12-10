import { Migration } from '@mikro-orm/migrations';

export class Migration20261202110024_data_exit extends Migration {

  override name = 'Migration20261202110024';

  override up(): void | Promise<void> {
    this.addSql(`create table "data_exit_parts" ("id" uuid not null default gen_random_uuid(), "run_id" uuid not null, "seq" int not null, "storage_key" text not null, "size_bytes" bigint not null, "sha256" text not null, "entries" int not null default 0, "oversize" boolean not null default false, "sealed_at" timestamptz not null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`alter table "data_exit_parts" add constraint "data_exit_parts_run_seq_unique" unique ("run_id", "seq");`);

    this.addSql(`create table "data_exit_part_files" ("id" uuid not null default gen_random_uuid(), "run_id" uuid not null, "part_seq" int not null, "attachment_id" uuid not null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`alter table "data_exit_part_files" add constraint "data_exit_part_files_run_attachment_unique" unique ("run_id", "attachment_id");`);

    this.addSql(`create table "data_exit_runs" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid null, "kind" text not null default 'scope', "mode" text not null, "include_files" boolean not null default true, "part_size_bytes" bigint not null, "module_ids" jsonb null, "status" text not null, "scheduled_for" timestamptz null, "started_at" timestamptz null, "finished_at" timestamptz null, "retention_expires_at" timestamptz null, "requested_by_user_id" uuid null, "progress_job_id" uuid null, "totals" jsonb null, "estimate" jsonb null, "checkpoint" jsonb null, "resumable" boolean not null default false, "attempt" int not null default 0, "last_heartbeat_at" timestamptz null, "cancel_requested" boolean not null default false, "error_code" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "data_exit_runs_status_scheduled_idx" on "data_exit_runs" ("status", "scheduled_for");`);
    this.addSql(`create index "data_exit_runs_tenant_created_idx" on "data_exit_runs" ("tenant_id", "created_at");`);

    this.addSql(`create table "data_exit_run_items" ("id" uuid not null default gen_random_uuid(), "run_id" uuid not null, "module_id" text not null, "strategy_id" text not null, "format" text not null default 'json', "position" int not null default 0, "status" text not null, "records_done" bigint not null default '0', "records_estimated" bigint null, "bytes_done" bigint not null default '0', "files_done" int not null default 0, "cursor" jsonb null, "restarted" boolean not null default false, "error_code" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "data_exit_run_items_run_module_idx" on "data_exit_run_items" ("run_id", "module_id");`);
  }

}
