import { Migration } from '@mikro-orm/migrations'

export class Migration20261218103000_audit_logs_recovery extends Migration {
  override up(): void {
    this.addSql(`create table "audit_log_recovery_namespaces" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid null, "scope_key" text not null, "realm" text not null, "state" text not null default 'initializing', "generation" int not null default 1, "protected_writers" jsonb not null, "payload_retention_hours" int null, "admission_capacity" int null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`)
    this.addSql(`create index "audit_recovery_namespace_tenant_org_idx" on "audit_log_recovery_namespaces" ("tenant_id", "organization_id");`)
    this.addSql(`alter table "audit_log_recovery_namespaces" add constraint "audit_recovery_namespace_scope_realm_unique" unique ("scope_key", "realm");`)
    this.addSql(`create table "audit_log_recovery_operations" ("id" uuid not null default gen_random_uuid(), "tenant_id" uuid not null, "organization_id" uuid null, "namespace_id" uuid not null, "operation_id" uuid not null, "issuance_id" uuid not null, "state" text not null default 'issued_unattempted', "generation" int not null, "revision" int not null default 1, "revision_token" uuid not null default gen_random_uuid(), "attempt" int not null default 0, "owner_token" uuid null, "dispatch_stage_id" uuid null, "quiescence_proof_id" text null, "key_id" text not null, "fingerprint" text not null, "payload_expires_at" timestamptz not null, "versions_json" jsonb not null, "evidence_json" jsonb null, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"));`)
    this.addSql(`create index "audit_recovery_operation_scope_idx" on "audit_log_recovery_operations" ("tenant_id", "organization_id", "state");`)
    this.addSql(`alter table "audit_log_recovery_operations" add constraint "audit_recovery_operation_identity_unique" unique ("namespace_id", "operation_id");`)
  }

  override down(): void {
    this.addSql('drop table if exists "audit_log_recovery_operations"')
    this.addSql('drop table if exists "audit_log_recovery_namespaces"')
  }
}
