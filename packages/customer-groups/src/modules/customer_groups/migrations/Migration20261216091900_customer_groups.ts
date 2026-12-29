import { Migration } from '@mikro-orm/migrations';
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill';

// Tenants that existed before `encryption.ts` declared this map never received it, so the
// approval decision notes would be stored as plaintext there. The entity id and fields are
// written literally so the migration keeps its meaning if the declared maps change later.
// `down()` stays empty: deleting by entity id would also remove maps seeded at tenant
// creation or edited by admins and silently switch encryption off.
export class Migration20261216091900_customer_groups extends Migration {

  override name = 'Migration20261216091900';

  override up(): void | Promise<void> {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'customer_groups:customer_purchase_approval',
      fields: [{ field: 'buyer_decision_note' }, { field: 'merchant_decision_note' }],
    }));
  }

  override down(): void | Promise<void> {}

}
