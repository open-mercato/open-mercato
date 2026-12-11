import { Migration } from '@mikro-orm/migrations'

export class Migration20261208110000_backup_recovery_workspace extends Migration {
  override name = 'Migration20261208110000'

  override up(): void {
    this.addSql('alter table "backup_runs" add column "recovery_workspace" jsonb null;')
  }

  override down(): void {
    this.addSql('alter table "backup_runs" drop column "recovery_workspace";')
  }
}
