import { Migration } from '@mikro-orm/migrations'

export class Migration20261211123000_data_exit_erasure extends Migration {
  override name = 'Migration20261211123000'

  override up(): void | Promise<void> {
    this.addSql(`
      alter table "data_exit_runs"
        add column if not exists "erasure_policy" text null,
        add column if not exists "reason_code" text null,
        add column if not exists "ticket_ref" text null,
        add column if not exists "subject_keys" jsonb null,
        add column if not exists "plan_hash" text null,
        add column if not exists "report_expires_at" timestamptz null,
        add column if not exists "approval_expires_at" timestamptz null,
        add column if not exists "approved_by_user_id" uuid null,
        add column if not exists "approved_at" timestamptz null,
        add column if not exists "rejected_by_user_id" uuid null,
        add column if not exists "rejected_at" timestamptz null,
        add column if not exists "erasure_report" jsonb null,
        add column if not exists "erasure_checkpoint" jsonb null;
    `)
    this.addSql(`
      alter table "data_exit_run_items"
        add column if not exists "erasure_checkpoint" jsonb null;
    `)
    this.addSql(`
      create index if not exists "data_exit_runs_active_erasure_idx"
        on "data_exit_runs" ("tenant_id", "status")
        where "status" in ('pending_approval', 'queued', 'running', 'incomplete') and "deleted_at" is null;
    `)
    this.addSql(`
      create index if not exists "data_exit_runs_approval_expires_idx"
        on "data_exit_runs" ("approval_expires_at")
        where "status" = 'pending_approval' and "deleted_at" is null;
    `)
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "data_exit_runs_approval_expires_idx";`)
    this.addSql(`drop index if exists "data_exit_runs_active_erasure_idx";`)
    this.addSql(`alter table "data_exit_run_items" drop column if exists "erasure_checkpoint";`)
    this.addSql(`
      alter table "data_exit_runs"
        drop column if exists "erasure_policy",
        drop column if exists "reason_code",
        drop column if exists "ticket_ref",
        drop column if exists "subject_keys",
        drop column if exists "plan_hash",
        drop column if exists "report_expires_at",
        drop column if exists "approval_expires_at",
        drop column if exists "approved_by_user_id",
        drop column if exists "approved_at",
        drop column if exists "rejected_by_user_id",
        drop column if exists "rejected_at",
        drop column if exists "erasure_report",
        drop column if exists "erasure_checkpoint";
    `)
  }
}
