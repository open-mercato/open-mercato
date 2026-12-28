import { Migration } from '@mikro-orm/migrations';

export class Migration20261215001104 extends Migration {

  override name = 'Migration20261215001104';

  override up(): void | Promise<void> {
    this.addSql(`alter table "backup_runs" add "execution_context" jsonb null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "backup_runs" drop column "execution_context";`);
  }

}
