import { Migration } from '@mikro-orm/migrations'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'

export class Migration20261218161106_customers_relationship_health extends Migration {
  override name = 'Migration20261218161106_customers_relationship_health'

  override up(): void {
    this.addSql('alter table "customer_entities" add column if not exists "relationship_health" text null, add column if not exists "relationship_health_hash" text null;')
    this.addSql('create index if not exists "customer_entities_relationship_health_hash_idx" on "customer_entities" ("tenant_id", "organization_id", "relationship_health_hash");')
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'customers:customer_entity',
      fields: [{ field: 'relationship_health', hashField: 'relationship_health_hash' }],
    }))
  }

  override down(): void {}
}
