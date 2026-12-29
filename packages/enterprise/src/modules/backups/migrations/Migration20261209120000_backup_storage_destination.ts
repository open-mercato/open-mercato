import { Migration } from '@mikro-orm/migrations'

export class Migration20261209120000_backup_storage_destination extends Migration {
  override name = 'Migration20261209120000'

  override up(): void {
    this.addSql('create sequence if not exists "backup_runs_enqueue_sequence_seq" start with 1 increment by 1;')
    this.addSql('alter table "backup_runs" add column "storage_destination_id" text null;')
    this.addSql('alter table "backup_runs" add column "enqueue_sequence" bigint null;')
    this.addSql(
      'create index "backup_runs_destination_status_finished_idx" on "backup_runs" ("storage_destination_id", "status", "finished_at");',
    )
    this.addSql(
      `create index "backup_runs_pending_enqueue_seq_idx" on "backup_runs" ("enqueue_sequence", "created_at", "id") where "status" = 'pending';`,
    )
  }

  override down(): void {
    this.addSql('drop index if exists "backup_runs_pending_enqueue_seq_idx";')
    this.addSql('drop index if exists "backup_runs_destination_status_finished_idx";')
    this.addSql('alter table "backup_runs" drop column if exists "enqueue_sequence";')
    this.addSql('alter table "backup_runs" drop column if exists "storage_destination_id";')
    this.addSql('drop sequence if exists "backup_runs_enqueue_sequence_seq";')
  }
}
