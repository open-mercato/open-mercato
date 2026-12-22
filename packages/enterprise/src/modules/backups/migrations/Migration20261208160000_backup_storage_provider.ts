import { Migration } from '@mikro-orm/migrations'

export class Migration20261208160000_backup_storage_provider extends Migration {
  override name = 'Migration20261208160000'

  override up(): void {
    this.addSql('alter table "backup_runs" add column "storage_provider_id" text null;')
  }

  override down(): void {
    this.addSql('alter table "backup_runs" drop column "storage_provider_id";')
  }
}
