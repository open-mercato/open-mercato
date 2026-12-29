import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261215121000_customers_meeting_fields extends Migration {
  override name = 'Migration20261215121000_customers_meeting_fields'

  override up(): void {
    this.addSql('alter table "customer_interactions" add column if not exists "meeting_url" text null;')
    this.addSql('alter table "customer_interactions" add column if not exists "meeting_provider" text null;')
    this.addSql('alter table "customer_interactions" add column if not exists "meeting_details" jsonb null;')
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'customers:customer_interaction',
      fields: [
        { field: 'meeting_url' },
        { field: 'meeting_details' },
        { field: 'participants' },
      ],
    }))
  }

  override down(): void {}
}
