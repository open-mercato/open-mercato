import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261215213000_agent_run_review_encryption extends Migration {
  override name = 'Migration20261215213000_agent_run_review_encryption'

  override up(): void {
    this.addSql(
      buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:agent_run_review', fields: [{ field: 'note' }] }),
    )
  }

  override down(): void {}
}
