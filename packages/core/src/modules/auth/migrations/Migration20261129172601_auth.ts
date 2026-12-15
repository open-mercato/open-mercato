import { Migration } from '@mikro-orm/migrations';

export class Migration20261129172601_auth extends Migration {

  override name = 'Migration20261129172601';

  override up(): void | Promise<void> {
    this.addSql(`create table "app_initializations" ("id" uuid not null, "name" text not null, "completed_at" timestamptz null, primary key ("id"));`);
    this.addSql(`alter table "app_initializations" add constraint "app_initializations_name_unique" unique ("name");`);
  }

  override down(): void {
    this.addSql('drop table "app_initializations";')
  }

}
