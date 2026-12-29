import { Migration } from '@mikro-orm/migrations';
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill';

// Tenant encryption maps are seeded only when a tenant is created, so a tenant that existed
// before `checkout:checkout_session` was declared in `encryption.ts` would store the buyer's
// e-mail, phone and addresses in plaintext. The entity id and fields are written literally so
// the migration keeps its meaning if the declared maps change later. `down()` stays empty:
// deleting by entity id would also remove maps seeded at tenant creation or edited by admins.
export class Migration20261214172900_checkout extends Migration {

  override name = 'Migration20261214172900';

  override up(): void | Promise<void> {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'checkout:checkout_session',
      fields: [
        { field: 'email' },
        { field: 'phone' },
        { field: 'shipping_address' },
        { field: 'billing_address' },
      ],
    }));
  }

  override down(): void | Promise<void> {}

}
