import { Migration } from '@mikro-orm/migrations'

export class Migration20261217054500_messages extends Migration {
  override name = 'Migration20261217054500'

  override up(): void {
    this.addSql(`create table "message_channel_inbox_states" (
      "id" uuid not null default gen_random_uuid(),
      "tenant_id" uuid not null,
      "organization_id" uuid null,
      "message_id" uuid not null,
      "recipient_user_id" uuid not null,
      "status" text not null default 'unread',
      "read_at" timestamptz null,
      "archived_at" timestamptz null,
      "deleted_at" timestamptz null,
      "created_at" timestamptz not null,
      "updated_at" timestamptz not null,
      primary key ("id"),
      constraint "message_channel_inbox_states_message_user_unique" unique ("message_id", "recipient_user_id")
    );`)
    this.addSql(`create index "message_channel_inbox_states_archive_idx"
      on "message_channel_inbox_states" ("tenant_id", "organization_id", "recipient_user_id", "archived_at");`)
  }

  override down(): void {
    this.addSql('drop table if exists "message_channel_inbox_states";')
  }
}
