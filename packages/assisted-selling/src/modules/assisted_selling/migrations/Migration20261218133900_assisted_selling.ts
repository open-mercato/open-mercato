import { Migration } from '@mikro-orm/migrations';
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill';

// Tenants that existed before `encryption.ts` declared these maps never received them, so
// message bodies, participant names and rejection reasons would be stored as plaintext there.
// The entity ids and fields are written literally so the migration keeps its meaning if the
// declared maps change later. `down()` stays empty: deleting by entity id would also remove
// maps seeded at tenant creation or edited by admins and silently switch encryption off.
export class Migration20261218133900_assisted_selling extends Migration {

  override name = 'Migration20261218133900';

  override up(): void | Promise<void> {
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'assisted_selling:assisted_selling_message',
      fields: [{ field: 'body' }],
    }));
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'assisted_selling:assisted_selling_participant',
      fields: [{ field: 'displayName' }],
    }));
    this.addSql(buildEncryptionMapBackfillSql({
      entityId: 'assisted_selling:assisted_selling_proposal',
      fields: [{ field: 'rejectionReason' }],
    }));
  }

  override down(): void | Promise<void> {}

}
