import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261224120000_sso_client_secret_encryption extends Migration {
  override up(): void {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'sso:sso_config',
      fields: [{ field: 'client_secret_enc' }],
    }))
  }

  override down(): void {}
}
