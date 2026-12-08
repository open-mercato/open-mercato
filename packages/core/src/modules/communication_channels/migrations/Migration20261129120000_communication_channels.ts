import { Migration } from '@mikro-orm/migrations';

export class Migration20261129120000_communication_channels extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table "communication_channels" add column "inbound_sources" jsonb null, add column "inbound_sources_updated_at" timestamptz null;`);
  }

  override async down(): Promise<void> {
    // Dropping the columns while a channel has selected sources would make it read
    // INBOX again after a later re-upgrade; follow the rollback procedure in
    // .ai/specs/2026-11-29-channel-inbound-sources.md first.
    this.addSql(`do $$ declare configured boolean; begin if exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'communication_channels' and column_name = 'inbound_sources') then execute 'select exists (select 1 from "communication_channels" where "inbound_sources" is not null)' into configured; if configured then raise exception 'communication_channels.inbound_sources is still set on some channels; follow the inbound sources rollback procedure before running this down migration'; end if; end if; end $$;`);
    this.addSql(`alter table "communication_channels" drop column if exists "inbound_sources", drop column if exists "inbound_sources_updated_at";`);
  }

}
