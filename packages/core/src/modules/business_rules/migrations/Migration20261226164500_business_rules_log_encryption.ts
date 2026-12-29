import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261226164500_business_rules_log_encryption extends Migration {
  override up(): void {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'business_rules:rule_execution_log',
      fields: [{ field: 'input_context' }, { field: 'output_context' }, { field: 'error_message' }],
    }))
  }

  // Keep the rules needed to read ciphertext after rollback, including any administrator edits.
  override down(): void {}
}
