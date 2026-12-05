import { Migration } from '@mikro-orm/migrations'

export class Migration20261204160000_wms extends Migration {
  override up(): void | Promise<void> {
    this.addSql(`alter table "wms_warehouses" add column "pack_location_id" uuid null;`)
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "wms_warehouses" drop column if exists "pack_location_id";`)
  }
}
