import { Migration } from '@mikro-orm/migrations'

export class Migration20261209120000_data_exit extends Migration {
  override name = 'Migration20261209120000'

  override up(): void | Promise<void> {
    this.addSql(
      `alter table "data_exit_runs" add column "archive_encrypted" boolean not null default false, add column "archive_password" text null;`,
    )
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "data_exit_runs" drop column "archive_encrypted", drop column "archive_password";`)
  }
}
