import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261226164600_webhooks_delivery_encryption extends Migration {
  override up(): void {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'webhooks:webhook_entity',
      fields: [{ field: 'custom_headers' }],
    }))
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'webhooks:webhook_delivery_entity',
      fields: [{ field: 'payload' }, { field: 'response_body' }, { field: 'response_headers' }],
    }))
  }

  // Keep the rules needed to read ciphertext after rollback, including any administrator edits.
  override down(): void {}
}
