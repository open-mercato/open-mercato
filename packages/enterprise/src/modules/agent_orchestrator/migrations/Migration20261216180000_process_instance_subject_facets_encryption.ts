import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261216180000_process_instance_subject_facets_encryption extends Migration {
  override name = 'Migration20261216180000_process_instance_subject_facets_encryption'

  override up(): void {
    this.addSql(
      buildEncryptionMapBackfillSql({
        entityId: 'agent_orchestrator:process_instance',
        fields: [{ field: 'subject_facets' }],
      }),
    )
  }

  override down(): void {}
}
