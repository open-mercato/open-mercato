import { Migration } from '@mikro-orm/migrations';

export class Migration20261222000000_warranty_claims extends Migration {

  override name = 'Migration20261222000000';

  override up(): void | Promise<void> {
    this.addSql(`create table "warranty_claim_return_label_operations" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "claim_id" uuid not null, "idempotency_key" text not null, "request_fingerprint" text not null, "payload_fingerprint" text not null, "status" text not null, "provider_supports_idempotency" boolean not null default false, "expected_updated_at" timestamptz(6) null, "lease_token" uuid null, "lease_expires_at" timestamptz(6) null, "label_url" text null, "tracking_number" text null, "carrier" text null, "external_label_id" text null, "last_error_code" text null, "completed_at" timestamptz(6) null, "created_at" timestamptz(6) not null, "updated_at" timestamptz(6) not null, constraint "warranty_claim_return_label_operations_pkey" primary key ("id"), constraint "warranty_claim_rl_ops_status_check" check ("status" in ('reserved', 'reconciling', 'completed', 'not_configured', 'superseded')));`);
    this.addSql(`create index "warranty_claim_rl_ops_claim_idx" on "warranty_claim_return_label_operations" ("tenant_id", "organization_id", "claim_id");`);
    this.addSql(`alter table "warranty_claim_return_label_operations" add constraint "warranty_claim_rl_ops_scope_key_unique" unique ("tenant_id", "organization_id", "idempotency_key");`);
    this.addSql(`create unique index "warranty_claim_rl_ops_active_claim_unique" on "warranty_claim_return_label_operations" ("tenant_id", "organization_id", "claim_id") where "status" in ('reserved', 'reconciling');`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "warranty_claim_return_label_operations" cascade;`);
  }

}
