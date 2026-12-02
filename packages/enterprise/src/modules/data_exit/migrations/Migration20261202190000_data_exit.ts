import { Migration } from '@mikro-orm/migrations';

export class Migration20261202190000_data_exit extends Migration {

  override name = 'Migration20261202190000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "data_exit_runs" add column "lease_id" uuid null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "data_exit_runs" drop column "lease_id";`);
  }

}
