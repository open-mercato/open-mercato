import { Migration } from '@mikro-orm/migrations'

export class Migration20261208142000_backup_execution_attempt extends Migration {
  override name = 'Migration20261208142000'

  override up(): void {
    this.addSql('alter table "backup_runs" add column "run_attempt_id" uuid null;')
  }

  override down(): void {
    this.addSql('alter table "backup_runs" drop column "run_attempt_id";')
  }
}
