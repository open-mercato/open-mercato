import { Migration } from '@mikro-orm/migrations'

// Recurring orders, phases 2–3. The ledger gets indexes on invoice_id and credit_memo_id for the
// recurring_invoice refusals (delete, undo and money edits of documents a recurrence issued), and
// sales_settings gets the organization's default settlement for cancelling a recurring order.
// Both changes are additive; existing rows get the default settlement `keep`.
export class Migration20261216120000_sales_recurring_invoicing extends Migration {
  override up(): void | Promise<void> {
    this.addSql(`create index if not exists "sales_recurring_periods_invoice_idx" on "sales_recurring_periods" ("invoice_id");`)
    this.addSql(`create index if not exists "sales_recurring_periods_credit_memo_idx" on "sales_recurring_periods" ("credit_memo_id");`)
    this.addSql(`alter table "sales_settings" add column if not exists "recurring_cancel_settlement" text not null default 'keep';`)
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "sales_settings" drop column if exists "recurring_cancel_settlement";`)
    this.addSql(`drop index if exists "sales_recurring_periods_credit_memo_idx";`)
    this.addSql(`drop index if exists "sales_recurring_periods_invoice_idx";`)
  }
}
