import { Migration } from '@mikro-orm/migrations'

export class Migration20261204180000_wms extends Migration {
  override up(): void | Promise<void> {
    this.addSql(
      `alter table "wms_inventory_reservations" add column "order_cancelled_at" timestamptz null;`,
    )
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "wms_inventory_reservations" drop column if exists "order_cancelled_at";`)
  }
}
