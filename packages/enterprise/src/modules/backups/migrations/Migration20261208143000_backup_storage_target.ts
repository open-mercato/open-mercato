import { Migration } from '@mikro-orm/migrations'

export class Migration20261208143000_backup_storage_target extends Migration {
  override name = 'Migration20261208143000'

  override up(): void {
    this.addSql('alter table "backup_runs" add column "storage_target_fingerprint" text null;')
  }

  override down(): void {
    this.addSql('alter table "backup_runs" drop column "storage_target_fingerprint";')
  }
}
