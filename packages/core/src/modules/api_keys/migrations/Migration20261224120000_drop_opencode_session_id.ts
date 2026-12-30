import { Migration } from '@mikro-orm/migrations'

export class Migration20261224120000_drop_opencode_session_id extends Migration {
  override name = 'Migration20261224120000_drop_opencode_session_id'

  override async up(): Promise<void> {
    this.addSql(`drop index if exists "api_keys_opencode_session_id_uq";`)
    this.addSql(`alter table "api_keys" drop column if exists "opencode_session_id";`)
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "api_keys" add column if not exists "opencode_session_id" text null;`)
    this.addSql(
      `create unique index if not exists "api_keys_opencode_session_id_uq" on "api_keys" ("opencode_session_id") where "opencode_session_id" is not null and "deleted_at" is null;`,
    )
  }
}
