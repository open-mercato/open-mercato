import { Migration } from '@mikro-orm/migrations'

export class Migration20261221120000_workflows extends Migration {
  override up(): void {
    this.addSql(`alter table "step_instances" add column if not exists "sub_status" varchar(64) null;`)
  }

  override down(): void {
    this.addSql(`alter table "step_instances" drop column if exists "sub_status";`)
  }
}
