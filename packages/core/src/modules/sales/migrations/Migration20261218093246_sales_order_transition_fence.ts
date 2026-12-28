import { Migration } from '@mikro-orm/migrations'

// Fenced order transitions for checkout (checkout spec §7.3 "Durable cancellation event",
// §14a rows 3 and 26). Both columns are additive: existing orders get null / false, so
// there is no data migration and no backfill. Every statement is idempotent.
export class Migration20261218093246_sales_order_transition_fence extends Migration {
  override up(): void | Promise<void> {
    this.addSql(
      `alter table "sales_orders" add column if not exists "cancellation_transition_id" uuid null, add column if not exists "staff_notification_deferred" boolean not null default false;`,
    )
  }

  override down(): void | Promise<void> {
    this.addSql(
      `alter table "sales_orders" drop column if exists "cancellation_transition_id", drop column if exists "staff_notification_deferred";`,
    )
  }
}
