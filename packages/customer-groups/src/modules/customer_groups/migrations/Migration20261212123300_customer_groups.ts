import { Migration } from '@mikro-orm/migrations';
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill';

// Tenants that existed before `encryption.ts` declared this map never received it, so
// `hold_reason` would be stored as plaintext there. The entity id and field are written
// literally so the migration keeps its meaning if the declared maps change later.
// `down()` stays empty: deleting by entity id would also remove maps seeded at tenant
// creation or edited by admins and silently switch encryption off.
export class Migration20261212123300_customer_groups extends Migration {

  override name = 'Migration20261212123300';

  override up(): void | Promise<void> {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'customer_groups:customer_credit_account',
      fields: [{ field: 'hold_reason' }],
    }));
  }

  override down(): void | Promise<void> {}

}
