import { Migration } from '@mikro-orm/migrations'

export const ENCRYPTION_MAPS_ACTIVE_SCOPE_INDEX = 'encryption_maps_active_scope_idx'

export class Migration20261225173000_encryption_maps_active_scope_idx extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      create index if not exists "${ENCRYPTION_MAPS_ACTIVE_SCOPE_INDEX}"
      on "encryption_maps" ("tenant_id", "organization_id", "created_at", "id")
      where is_active = true and deleted_at is null;
    `)
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "${ENCRYPTION_MAPS_ACTIVE_SCOPE_INDEX}";`)
  }
}
