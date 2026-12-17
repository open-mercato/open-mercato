import { Migration } from '@mikro-orm/migrations'

export class Migration20261216154656_calendar_sync_external_connection extends Migration {
  override up(): void {
    this.addSql('create index if not exists "calendar_sync_external_events_connection_idx" on "calendar_sync_external_events" ("connection_id");')
  }

  override down(): void {
    this.addSql('drop index if exists "calendar_sync_external_events_connection_idx";')
  }
}
