import { Migration } from '@mikro-orm/migrations';

export class Migration20261211080000_process_subject_currency extends Migration {

  override name = 'Migration20261211080000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "process_instances" add "subject_currency" varchar(3) null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "process_instances" drop column "subject_currency";`);
  }

}
