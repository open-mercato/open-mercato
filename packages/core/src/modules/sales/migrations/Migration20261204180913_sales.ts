import { Migration } from '@mikro-orm/migrations';

export class Migration20261204180913_sales extends Migration {

  override name = 'Migration20261204180913';

  override up(): void | Promise<void> {
    this.addSql(`alter table "sales_shipments" add "wms_packing_task_id" uuid null;`);
    this.addSql(`create unique index "sales_shipments_org_packing_task_unique_idx" on "sales_shipments" ("organization_id", "wms_packing_task_id") where deleted_at is null and wms_packing_task_id is not null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index "sales_shipments_org_packing_task_unique_idx";`);
    this.addSql(`alter table "sales_shipments" drop column "wms_packing_task_id";`);
  }

}
