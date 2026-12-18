import { Migration } from '@mikro-orm/migrations';

// Account-create idempotency migration and reporting-pilot activation state
// (.ai/specs/2026-09-09-general-ledger-account-balances.md, "Approved
// account-create migration"). Additive: two new tables, nothing existing is
// altered. `down()` drops both tables; receipts and scope state are lost,
// which re-opens every scope to keyless creates and disables the reports.
export class Migration20261130142143 extends Migration {

  override up(): void | Promise<void> {
    this.addSql(`create table "ledger_idempotency_receipts" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "actor_id" text not null, "operation" text not null, "key_hash" text not null, "key_epoch" bigint not null, "key_issue_date" date not null, "request_digest" text not null, "status" text not null, "attempt_id" uuid not null, "attempt_started_at" timestamptz not null, "response_status" int null, "response_body" jsonb null, "outcome_ref" text null, "reserved_at" timestamptz not null, "completed_at" timestamptz null, "response_purged_at" timestamptz null, primary key ("id"));`);
    this.addSql(`create index "ledger_idempotency_receipts_sweep_idx" on "ledger_idempotency_receipts" ("status", "reserved_at");`);
    this.addSql(`alter table "ledger_idempotency_receipts" add constraint "ledger_idempotency_receipts_key_unique" unique ("tenant_id", "organization_id", "actor_id", "operation", "key_hash");`);

    this.addSql(`create table "ledger_scope_states" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid not null, "idempotency_epoch" bigint not null default '1', "report_revision" bigint not null default '0', "idempotency_key_required" boolean not null default false, "key_required_since" timestamptz null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`);
    this.addSql(`alter table "ledger_scope_states" add constraint "ledger_scope_states_scope_unique" unique ("tenant_id", "organization_id");`);

    this.addSql(`alter table "ledger_idempotency_receipts" add constraint "ledger_idempotency_receipts_status_check" check (status in ('pending', 'completed'));`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "ledger_idempotency_receipts" cascade;`);
    this.addSql(`drop table if exists "ledger_scope_states" cascade;`);
  }

}
