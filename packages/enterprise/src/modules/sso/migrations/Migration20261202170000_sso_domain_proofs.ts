import { Migration } from '@mikro-orm/migrations'

export class Migration20261202170000_sso_domain_proofs extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `create table "sso_domain_proofs" (` +
      `"id" uuid not null default gen_random_uuid(), ` +
      `"sso_config_id" uuid not null, ` +
      `"tenant_id" uuid not null, ` +
      `"organization_id" uuid not null, ` +
      `"normalized_domain" text not null, ` +
      `"challenge_digest" text null, ` +
      `"challenge_version" int not null default 0, ` +
      `"expires_at" timestamptz null, ` +
      `"verified_at" timestamptz null, ` +
      `"released_at" timestamptz null, ` +
      `"released_by_user_id" uuid null, ` +
      `"release_reason" text null, ` +
      `"last_check_at" timestamptz null, ` +
      `"last_check_status" text null, ` +
      `"created_at" timestamptz not null, ` +
      `"updated_at" timestamptz not null, ` +
      `constraint "sso_domain_proofs_pkey" primary key ("id")` +
      `);`,
    )
    this.addSql(
      `alter table "sso_domain_proofs" add constraint "sso_domain_proofs_config_domain_unique" unique ("sso_config_id", "normalized_domain");`,
    )
    this.addSql(
      `create index "sso_domain_proofs_tenant_org_idx" on "sso_domain_proofs" ("tenant_id", "organization_id");`,
    )
    this.addSql(
      `create index "sso_domain_proofs_domain_idx" on "sso_domain_proofs" ("normalized_domain");`,
    )
    this.addSql(
      `create unique index "sso_domain_proofs_verified_domain_unique" on "sso_domain_proofs" ("normalized_domain") where "verified_at" is not null and "released_at" is null;`,
    )
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "sso_domain_proofs_verified_domain_unique";`)
    this.addSql(`drop table if exists "sso_domain_proofs" cascade;`)
  }
}
