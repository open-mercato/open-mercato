import { Migration } from '@mikro-orm/migrations'

export class Migration20261208141000_backup_deletion_claim extends Migration {
  override name = 'Migration20261208141000'

  override up(): void {
    this.addSql('alter table "backup_runs" add column "deletion_claim" jsonb null;')
  }

  override down(): void {
    this.addSql('alter table "backup_runs" drop column "deletion_claim";')
  }
}
