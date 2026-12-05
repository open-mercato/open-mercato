import { Migration } from '@mikro-orm/migrations'

export class Migration20261204190000_wms extends Migration {
  override up(): void | Promise<void> {
    this.addSql(
      `create table "wms_packing_tasks" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "metadata" jsonb null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, "pick_wave_id" uuid not null, "warehouse_id" uuid not null, "sales_order_id" uuid not null, "sales_shipment_id" uuid null, "pack_location_id" uuid not null, "status" text not null default 'open', "label_status" text not null default 'none', "label_request_id" uuid null, primary key ("id"));`,
    )
    this.addSql(
      `create index "wms_packing_tasks_org_tenant_idx" on "wms_packing_tasks" ("organization_id", "tenant_id");`,
    )
    this.addSql(
      `create index "wms_packing_tasks_org_warehouse_status_idx" on "wms_packing_tasks" ("organization_id", "warehouse_id", "status");`,
    )
    this.addSql(
      `create index "wms_packing_tasks_org_order_status_idx" on "wms_packing_tasks" ("organization_id", "sales_order_id", "status");`,
    )
    this.addSql(
      `create unique index "wms_packing_tasks_org_wave_order_unique_idx" on "wms_packing_tasks" ("organization_id", "pick_wave_id", "sales_order_id") where deleted_at is null;`,
    )
    this.addSql(
      `create unique index "wms_packing_tasks_org_shipment_unique_idx" on "wms_packing_tasks" ("organization_id", "sales_shipment_id") where deleted_at is null and sales_shipment_id is not null;`,
    )
    this.addSql(
      `alter table "wms_packing_tasks" add constraint "wms_packing_tasks_pick_wave_id_foreign" foreign key ("pick_wave_id") references "wms_pick_waves" ("id");`,
    )
    this.addSql(
      `alter table "wms_packing_tasks" add constraint "wms_packing_tasks_warehouse_id_foreign" foreign key ("warehouse_id") references "wms_warehouses" ("id");`,
    )

    this.addSql(
      `create table "wms_packing_task_lines" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "metadata" jsonb null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, "packing_task_id" uuid not null, "pick_task_id" uuid not null, "catalog_variant_id" uuid not null, "lot_id" uuid null, "serial_number" text null, "quantity_picked" numeric(16,4) not null, "quantity_packed" numeric(16,4) not null default '0', primary key ("id"));`,
    )
    this.addSql(
      `create index "wms_packing_task_lines_org_tenant_idx" on "wms_packing_task_lines" ("organization_id", "tenant_id");`,
    )
    this.addSql(
      `create index "wms_packing_task_lines_org_task_idx" on "wms_packing_task_lines" ("organization_id", "packing_task_id");`,
    )
    this.addSql(
      `alter table "wms_packing_task_lines" add constraint "wms_packing_task_lines_packing_task_id_foreign" foreign key ("packing_task_id") references "wms_packing_tasks" ("id");`,
    )
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "wms_packing_task_lines" drop constraint if exists "wms_packing_task_lines_packing_task_id_foreign";`)
    this.addSql(`drop table if exists "wms_packing_task_lines" cascade;`)
    this.addSql(`alter table "wms_packing_tasks" drop constraint if exists "wms_packing_tasks_warehouse_id_foreign";`)
    this.addSql(`alter table "wms_packing_tasks" drop constraint if exists "wms_packing_tasks_pick_wave_id_foreign";`)
    this.addSql(`drop table if exists "wms_packing_tasks" cascade;`)
  }
}
