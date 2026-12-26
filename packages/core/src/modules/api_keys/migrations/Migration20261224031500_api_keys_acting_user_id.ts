import { Migration } from '@mikro-orm/migrations';

export class Migration20261224031500_api_keys_acting_user_id extends Migration {

  override name = 'Migration20261224031500';

  override async up(): Promise<void> {
    this.addSql(`alter table "api_keys" add column if not exists "acting_user_id" uuid null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "api_keys" drop column if exists "acting_user_id";`);
  }

}
