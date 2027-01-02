import { Migration } from '@mikro-orm/migrations'

export class Migration20261227201500_calendar_sync_share_event_details_default extends Migration {
  override up(): void {
    this.addSql('alter table "calendar_sync_connections" alter column "share_event_details" set default false;')
  }

  override down(): void {
    this.addSql('alter table "calendar_sync_connections" alter column "share_event_details" set default true;')
  }
}
