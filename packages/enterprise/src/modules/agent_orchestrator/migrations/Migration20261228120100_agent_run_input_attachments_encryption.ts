import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261228120100_agent_run_input_attachments_encryption extends Migration {
  override name = 'Migration20261228120100_agent_run_input_attachments_encryption'

  override up(): void {
    this.addSql(
      buildEncryptionMapBackfillSql({
        entityId: 'agent_orchestrator:agent_run',
        fields: [{ field: 'input_attachments' }],
      }),
    )
  }

  override down(): void {}
}
