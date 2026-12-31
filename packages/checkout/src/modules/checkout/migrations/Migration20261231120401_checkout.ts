import { Migration } from '@mikro-orm/migrations';

export class Migration20261231120401_checkout extends Migration {

  override name = 'Migration20261231120401';

  override up(): void | Promise<void> {
    this.addSql(`create table "checkout_session_attempts" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "session_id" uuid not null, "attempt" int not null, "idempotency_key" text not null, "outcome" text not null default 'in_flight', "sales_order_id" uuid null, "sales_quote_id" uuid null, "terminal_result" jsonb null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`alter table "checkout_session_attempts" add constraint "checkout_session_attempts_attempt_unique" unique ("tenant_id", "session_id", "attempt");`);
    this.addSql(`alter table "checkout_session_attempts" add constraint "checkout_session_attempts_idempotency_key_unique" unique ("tenant_id", "organization_id", "session_id", "idempotency_key");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "checkout_session_attempts" cascade;`);
  }

}
