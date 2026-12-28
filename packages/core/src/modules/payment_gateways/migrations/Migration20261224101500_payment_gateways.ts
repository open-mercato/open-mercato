import { Migration } from '@mikro-orm/migrations'

export class Migration20261224101500_payment_gateways extends Migration {

  override up(): void | Promise<void> {
    this.addSql(`alter table "gateway_transactions" add column "refunded_amount" numeric not null default '0';`)
    // Backfill the refunded-to-date ledger from succeeded refund operations. Fully refunded
    // transactions with no recoverable operation rows fall back to the captured amount, or to
    // the authorized amount when the captured ledger is still empty, so a later refund cannot
    // pay the same capture twice. Partial refunds without operation rows have no recoverable
    // amount and start at 0.
    this.addSql(`update "gateway_transactions" as t set "refunded_amount" = least(case when t."captured_amount" > 0 then t."captured_amount" else t."amount" end, coalesce((select sum((o."result"->>'refundedAmount')::numeric) from "gateway_payment_operations" as o where o."transaction_id" = t."id" and o."operation_type" = 'refund' and o."status" = 'succeeded'), case when t."unified_status" = 'refunded' then case when t."captured_amount" > 0 then t."captured_amount" else t."amount" end else 0 end));`)
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "gateway_transactions" drop column "refunded_amount";`)
  }

}
