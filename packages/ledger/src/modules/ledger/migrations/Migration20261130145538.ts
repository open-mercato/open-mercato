import { Migration } from '@mikro-orm/migrations';

// Base-currency fence for ledger postings (PR 6 of the account-balances plan):
// the base currency a scope's postings are fenced to, and when it was recorded
// or attested. Additive, nullable; `down()` drops both columns, which removes
// the fence (currency base changes are then refused only while postings exist,
// and the reports withhold figures until the base is attested again).
export class Migration20261130145538 extends Migration {

  override up(): void | Promise<void> {
    this.addSql(`alter table "ledger_scope_states" add "posting_base_currency_id" uuid null, add "base_currency_attested_at" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "ledger_scope_states" drop column "posting_base_currency_id", drop column "base_currency_attested_at";`);
  }

}
