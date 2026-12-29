import { Migration } from '@mikro-orm/migrations';
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill';

// `defaultEncryptionMaps` in `../encryption.ts` reach only tenants created afterwards, so a tenant
// that predates the cart module keeps writing `carts.email` and `carts.note` as plaintext. The
// entity id and fields are written literally so this migration keeps its meaning if the declared
// map changes later. `down()` stays empty: deleting by entity_id would also remove maps seeded at
// tenant creation or edited by admins and switch encryption off for carts.
export class Migration20261212123500_cart extends Migration {

  override name = 'Migration20261212123500';

  override up(): void | Promise<void> {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'cart:cart',
      fields: [{ field: 'email' }, { field: 'note' }],
    }));
  }

  override down(): void | Promise<void> {}

}
