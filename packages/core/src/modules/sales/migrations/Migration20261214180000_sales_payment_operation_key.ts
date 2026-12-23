import { Migration } from '@mikro-orm/migrations'

// The opt-in payment operation key (checkout spec §7.2 "Payment operation key").
// Every existing payment gets a null key, so the partial unique index cannot
// conflict with legacy rows that repeat a payment_reference, and the ledger starts
// empty: no data migration and no backfill.
//
// The index on sales_payments is built CONCURRENTLY so the scan does not block
// payment writes on a large table; CREATE INDEX CONCURRENTLY cannot run inside a
// transaction, hence isTransactional() => false. Each statement is idempotent, and
// the index is dropped first so a retried build removes an INVALID stub left by a
// failed one.
export class Migration20261214180000_sales_payment_operation_key extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void | Promise<void> {
    this.addSql(`alter table "sales_payments" add column if not exists "operation_key" text null;`)
    this.addSql(`drop index concurrently if exists "sales_payments_order_operation_key_unique";`)
    this.addSql(
      `create unique index concurrently "sales_payments_order_operation_key_unique" on "sales_payments" ("order_id", "operation_key") where "operation_key" is not null;`,
    )
    this.addSql(
      `create table if not exists "sales_payment_operation_keys" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "order_id" uuid not null, "operation_key" text not null, "payment_id" uuid null, "original_payment_id" uuid not null, "amount_amount" numeric not null, "amount_currency_code" text not null, "amount_currency_decimal_places" int not null, "created_at" timestamptz not null, "updated_at" timestamptz not null, constraint "sales_payment_operation_keys_pkey" primary key ("id"), constraint "sales_payment_operation_keys_order_key_unique" unique ("order_id", "operation_key"), constraint "sales_payment_operation_keys_original_payment_unique" unique ("original_payment_id"));`,
    )
    this.addSql(
      `create index if not exists "sales_payment_operation_keys_scope_idx" on "sales_payment_operation_keys" ("tenant_id", "organization_id", "order_id");`,
    )
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "sales_payment_operation_keys";`)
    this.addSql(`drop index concurrently if exists "sales_payments_order_operation_key_unique";`)
    this.addSql(`alter table "sales_payments" drop column if exists "operation_key";`)
  }
}
