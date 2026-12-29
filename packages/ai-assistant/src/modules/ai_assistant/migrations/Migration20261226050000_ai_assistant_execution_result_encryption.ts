import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261226050000_ai_assistant_execution_result_encryption extends Migration {
  override up(): void {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'ai_assistant:ai_pending_action',
      fields: [{ field: 'execution_result' }],
    }))
  }

  // Removing encryption rules would make stored execution results unreadable.
  override down(): void {}
}
