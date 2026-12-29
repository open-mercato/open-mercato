import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261218090000_email_thread_summary_encryption_backfill extends Migration {
  override name = 'Migration20261218090000_email_thread_summary_encryption_backfill'

  override up(): void {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'customers:customer_email_thread_summary',
      fields: [{ field: 'summary' }],
    }))
  }

  override down(): void {}
}
