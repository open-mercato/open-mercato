import { Migration } from '@mikro-orm/migrations';

export class Migration20261204203000_shipping_carriers extends Migration {

  override up(): void | Promise<void> {
    this.addSql(`create table "carrier_label_purchase_attempts" ("id" uuid not null default gen_random_uuid(), "packing_task_id" uuid not null, "label_request_id" uuid not null, "provider_key" text null, "request_input" jsonb null, "shipment_id" uuid null, "outcome" text not null default 'claimed', "organization_id" uuid not null, "tenant_id" uuid not null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`alter table "carrier_label_purchase_attempts" add constraint "carrier_label_purchase_attempts_scope_unique" unique ("organization_id", "tenant_id", "packing_task_id", "label_request_id");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "carrier_label_purchase_attempts";`);
  }

}
