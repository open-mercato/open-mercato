import { Migration } from '@mikro-orm/migrations';

export class Migration20261221120000_catalog extends Migration {

  override async up(): Promise<void> {
    // Preserve price read access for existing roles and user ACLs that already manage pricing.
    // Do not backfill from catalog.products.view so copywriter roles stay without price access.
    this.addSql(`
      update "role_acls" as ra
      set
        "features_json" = ra."features_json" || '"catalog.pricing.view"'::jsonb,
        "updated_at" = now()
      where ra."deleted_at" is null
        and ra."features_json" is not null
        and jsonb_typeof(ra."features_json") = 'array'
        and ra."features_json" ? 'catalog.pricing.manage'
        and not (ra."features_json" ? 'catalog.pricing.view');
    `);
    this.addSql(`
      update "user_acls" as ua
      set
        "features_json" = ua."features_json" || '"catalog.pricing.view"'::jsonb,
        "updated_at" = now()
      where ua."deleted_at" is null
        and ua."features_json" is not null
        and jsonb_typeof(ua."features_json") = 'array'
        and ua."features_json" ? 'catalog.pricing.manage'
        and not (ua."features_json" ? 'catalog.pricing.view');
    `);
  }

  override async down(): Promise<void> {
    // No-op: migrated grants cannot be distinguished from intentionally assigned catalog.pricing.view grants.
  }

}
