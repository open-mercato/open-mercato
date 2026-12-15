import { Migration } from '@mikro-orm/migrations'

export class Migration20261207150000_data_exit extends Migration {
  override name = 'Migration20261207150000'

  override up(): void | Promise<void> {
    this.addSql(`alter table "data_exit_runs" add column "subject_request" jsonb null;`)
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "data_exit_runs" drop column "subject_request";`)
  }
}
