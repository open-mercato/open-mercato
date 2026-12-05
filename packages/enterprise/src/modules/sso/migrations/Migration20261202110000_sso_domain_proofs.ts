import { Migration } from '@mikro-orm/migrations'

export class Migration20261202110000_sso_domain_proofs extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create table if not exists "sso_domain_proofs" ("id" uuid not null default gen_random_uuid(), "sso_config_id" uuid not null, "tenant_id" uuid null, "organization_id" uuid not null, "domain" text not null, "challenge_issued_at" timestamptz null, "challenge_expires_at" timestamptz null, "last_checked_at" timestamptz null, "last_check_result" text null, "verified_at" timestamptz null, "verified_by_user_id" uuid null, "released_at" timestamptz null, "released_by_user_id" uuid null, "release_reason" text null, "created_at" timestamptz not null, "updated_at" timestamptz not null, constraint "sso_domain_proofs_pkey" primary key ("id"));`)
    this.addSql('create index if not exists "sso_domain_proofs_config_idx" on "sso_domain_proofs" ("sso_config_id");')
    this.addSql('create index if not exists "sso_domain_proofs_domain_idx" on "sso_domain_proofs" ("domain");')
    this.addSql('create unique index if not exists "sso_domain_proofs_active_claim_uq" on "sso_domain_proofs" ("sso_config_id", "domain") where "released_at" is null;')
    this.addSql('create unique index if not exists "sso_domain_proofs_verified_domain_uq" on "sso_domain_proofs" ("domain") where "verified_at" is not null and "released_at" is null;')
  }

  override async down(): Promise<void> {
    this.addSql('drop table if exists "sso_domain_proofs" cascade;')
  }
}
