import { Migration } from '@mikro-orm/migrations';

export class Migration20261129120000_communication_channels extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table "communication_channels" add column "inbound_sources" jsonb null, add column "inbound_sources_updated_at" timestamptz null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "communication_channels" drop column if exists "inbound_sources", drop column if exists "inbound_sources_updated_at";`);
  }

}
