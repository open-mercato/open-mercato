import { Migration } from '@mikro-orm/migrations'

export class Migration20261215120000_custom_entity_privacy_policy extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table "custom_entities" add column if not exists "privacy_policy_json" jsonb null;`)
    this.addSql(`alter table "custom_entities_storage" add column if not exists "anonymized_at" timestamptz(6) null;`)
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "custom_entities_storage" drop column if exists "anonymized_at";`)
    this.addSql(`alter table "custom_entities" drop column if exists "privacy_policy_json";`)
  }
}
