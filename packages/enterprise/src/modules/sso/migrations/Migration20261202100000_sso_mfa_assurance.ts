import { Migration } from '@mikro-orm/migrations'

export class Migration20261202100000_sso_mfa_assurance extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table "sso_configs" add column if not exists "mfa_assurance_acr_values" jsonb not null default '[]';`)
    this.addSql(`alter table "sso_configs" add column if not exists "mfa_assurance_amr_values" jsonb not null default '[]';`)
  }

  override async down(): Promise<void> {
    this.addSql('alter table "sso_configs" drop column if exists "mfa_assurance_amr_values";')
    this.addSql('alter table "sso_configs" drop column if exists "mfa_assurance_acr_values";')
  }
}
