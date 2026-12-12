import { Migration } from '@mikro-orm/migrations'

export class Migration20261208140000_backup_attempt_ownership extends Migration {
  override name = 'Migration20261208140000'

  override up(): void {
    this.addSql('alter table "backup_runs" add column "schedule_delivery_key" text null, add column "verify_attempt_id" uuid null, add column "verify_started_at" timestamptz null, add column "verify_heartbeat_at" timestamptz null;')
    this.addSql('alter table "backup_runs" add constraint "backup_runs_schedule_delivery_key_unique" unique ("schedule_delivery_key");')
  }

  override down(): void {
    this.addSql('alter table "backup_runs" drop constraint "backup_runs_schedule_delivery_key_unique";')
    this.addSql('alter table "backup_runs" drop column "schedule_delivery_key", drop column "verify_attempt_id", drop column "verify_started_at", drop column "verify_heartbeat_at";')
  }
}
