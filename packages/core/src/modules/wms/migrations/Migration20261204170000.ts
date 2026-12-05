import { Migration } from '@mikro-orm/migrations'

export class Migration20261204170000_wms extends Migration {
  override up(): void | Promise<void> {
    this.addSql(
      `create table "wms_pick_waves" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "metadata" jsonb null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, "warehouse_id" uuid not null, "name" text not null, "status" text not null default 'draft', "priority" int not null default 0, primary key ("id"));`,
    )
    this.addSql(
      `create index "wms_pick_waves_org_tenant_idx" on "wms_pick_waves" ("organization_id", "tenant_id");`,
    )
    this.addSql(
      `create index "wms_pick_waves_org_warehouse_status_priority_idx" on "wms_pick_waves" ("organization_id", "warehouse_id", "status", "priority");`,
    )
    this.addSql(
      `alter table "wms_pick_waves" add constraint "wms_pick_waves_warehouse_id_foreign" foreign key ("warehouse_id") references "wms_warehouses" ("id");`,
    )

    this.addSql(
      `create table "wms_pick_tasks" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "metadata" jsonb null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, "pick_wave_id" uuid not null, "warehouse_id" uuid not null, "reservation_id" uuid not null, "source_balance_id" uuid not null, "sales_order_id" uuid not null, "catalog_variant_id" uuid not null, "source_location_id" uuid not null, "pack_location_id" uuid not null, "lot_id" uuid null, "serial_number" text null, "quantity_requested" numeric(16,4) not null, "quantity_picked" numeric(16,4) not null default '0', "zero_short_result" jsonb null, "movement_attempt" int not null default 1, "status" text not null default 'open', "assigned_to" uuid null, primary key ("id"));`,
    )
    this.addSql(
      `create index "wms_pick_tasks_org_tenant_idx" on "wms_pick_tasks" ("organization_id", "tenant_id");`,
    )
    this.addSql(
      `create index "wms_pick_tasks_org_wave_status_idx" on "wms_pick_tasks" ("organization_id", "pick_wave_id", "status");`,
    )
    this.addSql(
      `create index "wms_pick_tasks_org_assigned_status_idx" on "wms_pick_tasks" ("organization_id", "assigned_to", "status");`,
    )
    this.addSql(
      `create index "wms_pick_tasks_org_order_status_idx" on "wms_pick_tasks" ("organization_id", "sales_order_id", "status");`,
    )
    this.addSql(
      `create unique index "wms_pick_tasks_live_bucket_unique_idx" on "wms_pick_tasks" ("organization_id", "reservation_id", "source_balance_id") where deleted_at is null and status in ('open', 'in_progress');`,
    )
    this.addSql(
      `alter table "wms_pick_tasks" add constraint "wms_pick_tasks_pick_wave_id_foreign" foreign key ("pick_wave_id") references "wms_pick_waves" ("id");`,
    )
    this.addSql(
      `alter table "wms_pick_tasks" add constraint "wms_pick_tasks_warehouse_id_foreign" foreign key ("warehouse_id") references "wms_warehouses" ("id");`,
    )
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "wms_pick_tasks" drop constraint if exists "wms_pick_tasks_warehouse_id_foreign";`)
    this.addSql(`alter table "wms_pick_tasks" drop constraint if exists "wms_pick_tasks_pick_wave_id_foreign";`)
    this.addSql(`drop table if exists "wms_pick_tasks" cascade;`)
    this.addSql(`alter table "wms_pick_waves" drop constraint if exists "wms_pick_waves_warehouse_id_foreign";`)
    this.addSql(`drop table if exists "wms_pick_waves" cascade;`)
  }
}
