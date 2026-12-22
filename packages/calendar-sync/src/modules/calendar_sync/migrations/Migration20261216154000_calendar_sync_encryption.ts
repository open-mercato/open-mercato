import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261216154000_calendar_sync_encryption extends Migration {
  override up(): void {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'calendar_sync:calendar_external_event',
      fields: [
        { field: 'title' },
        { field: 'description' },
        { field: 'location' },
        { field: 'meeting_url' },
        { field: 'organizer_email' },
        { field: 'meeting_details' },
        { field: 'attendees' },
      ],
    }))
  }

  override down(): void {}
}
