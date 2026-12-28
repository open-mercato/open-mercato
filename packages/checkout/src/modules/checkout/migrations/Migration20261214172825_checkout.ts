import { Migration } from '@mikro-orm/migrations';

export class Migration20261214172825_checkout extends Migration {

  override name = 'Migration20261214172825';

  override up(): void | Promise<void> {
    this.addSql(`create table "checkout_sessions" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "token_hash" text not null, "cart_id" uuid not null, "store_id" uuid null, "link_id" uuid null, "channel" text not null, "status" text not null default 'open', "step" text not null default 'contact', "currency_code" text not null, "locale" text not null, "email" text null, "phone" text null, "customer_id" uuid null, "customer_user_id" uuid null, "shipping_address" jsonb null, "billing_address" jsonb null, "billing_same_as_shipping" boolean not null default false, "shipping_method" jsonb null, "quoted_totals" jsonb null, "delivery_window_id" uuid null, "payment_method_code" text null, "payment_intent_ref" text null, "payment_expires_at" timestamptz null, "purchase_order_number" text null, "credit_reservation_key" text null, "stock_reservation_key" text null, "submit_idempotency_key" text null, "submit_attempt" int not null default 0, "submit_progress" text null, "link_slot_attempt" int null, "submit_started_at" timestamptz null, "outcome_kind" text null, "sales_order_id" uuid null, "sales_quote_id" uuid null, "terms_accepted_at" timestamptz null, "consent_flags" jsonb null, "failure_code" text null, "failure_detail" text null, "expires_at" timestamptz not null, "completed_at" timestamptz null, "pending_events" jsonb null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "checkout_sessions_pending_events_index" on "checkout_sessions" ("tenant_id", "updated_at") where pending_events is not null;`);
    this.addSql(`create index "checkout_sessions_tenant_id_cart_id_status_index" on "checkout_sessions" ("tenant_id", "cart_id", "status");`);
    this.addSql(`create index "checkout_sessions_tenant_id_status_expires_at_index" on "checkout_sessions" ("tenant_id", "status", "expires_at");`);
    this.addSql(`create unique index "checkout_sessions_live_cart_unique" on "checkout_sessions" ("tenant_id", "organization_id", "cart_id") where status in ('open', 'awaiting_approval', 'submitting', 'awaiting_payment') or (status = 'failed' and submit_progress = 'compensating');`);
    this.addSql(`alter table "checkout_sessions" add constraint "checkout_sessions_token_hash_unique" unique ("token_hash");`);

    this.addSql(`create table "checkout_session_events" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "session_id" uuid not null, "kind" text not null, "payload" jsonb null, "actor" text not null, "created_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`create index "checkout_session_events_tenant_id_organization_id__7e94d_index" on "checkout_session_events" ("tenant_id", "organization_id", "session_id", "created_at");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "checkout_session_events" cascade;`);
    this.addSql(`drop table if exists "checkout_sessions" cascade;`);
  }

}
