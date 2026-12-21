import { Migration } from '@mikro-orm/migrations';

export class Migration20261215120000_communication_channels extends Migration {

  override name = 'Migration20261215120000';

  override up(): void | Promise<void> {
    this.addSql(`alter table "communication_channels" add column if not exists "lifecycle_generation" bigint not null default 0;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "communication_channels" drop column if exists "lifecycle_generation";`);
  }

}
