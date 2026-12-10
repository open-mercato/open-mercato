import { Migration } from '@mikro-orm/migrations'

export class Migration20261202120000_portal_mfa_principal extends Migration {
  override up(): void | Promise<void> {
    this.addSql(`alter table "user_mfa_methods" add column "principal_type" text check ("principal_type" in ('user', 'customer_user')) not null default 'user';`)
    this.addSql(`drop index if exists "idx_user_mfa_methods_user_type";`)
    this.addSql(`create index "idx_user_mfa_methods_principal_type" on "user_mfa_methods" ("principal_type", "user_id", "type", "is_active");`)

    this.addSql(`alter table "mfa_recovery_codes" add column "principal_type" text check ("principal_type" in ('user', 'customer_user')) not null default 'user';`)
    this.addSql(`drop index if exists "idx_mfa_recovery_codes_user";`)
    this.addSql(`create index "idx_mfa_recovery_codes_principal" on "mfa_recovery_codes" ("principal_type", "user_id", "is_used");`)

    this.addSql(`alter table "mfa_challenges" add column "principal_type" text check ("principal_type" in ('user', 'customer_user')) not null default 'user', add column "organization_id" uuid null, add column "flow" text check ("flow" in ('password', 'magic_link', 'invitation')) null, add column "step" text check ("step" in ('challenge', 'enroll')) not null default 'challenge';`)

    this.addSql(`alter table "mfa_verification_states" add column "principal_type" text check ("principal_type" in ('user', 'customer_user')) not null default 'user';`)
    this.addSql(`alter table "mfa_verification_states" drop constraint if exists "mfa_verification_states_tenant_id_user_id_unique";`)
    this.addSql(`alter table "mfa_verification_states" add constraint "mfa_verification_states_tenant_principal_user_unique" unique ("tenant_id", "principal_type", "user_id");`)

    this.addSql(`alter table "mfa_enforcement_policies" add column "audience" text check ("audience" in ('backoffice', 'portal')) not null default 'backoffice';`)
    this.addSql(`drop index if exists "idx_mfa_enforcement_scope";`)
    this.addSql(`create index "idx_mfa_enforcement_audience_scope" on "mfa_enforcement_policies" ("audience", "scope", "tenant_id");`)
  }

  override down(): void | Promise<void> {
    this.addSql(`delete from "mfa_recovery_codes" where "principal_type" = 'customer_user';`)
    this.addSql(`delete from "user_mfa_methods" where "principal_type" = 'customer_user';`)
    this.addSql(`delete from "mfa_challenges" where "principal_type" = 'customer_user';`)
    this.addSql(`delete from "mfa_enforcement_policies" where "audience" = 'portal';`)
    this.addSql(`delete from "mfa_verification_states" where "principal_type" = 'customer_user';`)

    this.addSql(`alter table "mfa_verification_states" drop constraint if exists "mfa_verification_states_tenant_principal_user_unique";`)
    this.addSql(`alter table "mfa_verification_states" drop column if exists "principal_type";`)
    this.addSql(`alter table "mfa_verification_states" add constraint "mfa_verification_states_tenant_id_user_id_unique" unique ("tenant_id", "user_id");`)

    this.addSql(`drop index if exists "idx_mfa_enforcement_audience_scope";`)
    this.addSql(`alter table "mfa_enforcement_policies" drop column if exists "audience";`)
    this.addSql(`create index "idx_mfa_enforcement_scope" on "mfa_enforcement_policies" ("scope", "tenant_id");`)

    this.addSql(`alter table "mfa_challenges" drop column if exists "step", drop column if exists "flow", drop column if exists "organization_id", drop column if exists "principal_type";`)

    this.addSql(`drop index if exists "idx_mfa_recovery_codes_principal";`)
    this.addSql(`alter table "mfa_recovery_codes" drop column if exists "principal_type";`)
    this.addSql(`create index "idx_mfa_recovery_codes_user" on "mfa_recovery_codes" ("user_id", "is_used");`)

    this.addSql(`drop index if exists "idx_user_mfa_methods_principal_type";`)
    this.addSql(`alter table "user_mfa_methods" drop column if exists "principal_type";`)
    this.addSql(`create index "idx_user_mfa_methods_user_type" on "user_mfa_methods" ("user_id", "type", "is_active");`)
  }
}
