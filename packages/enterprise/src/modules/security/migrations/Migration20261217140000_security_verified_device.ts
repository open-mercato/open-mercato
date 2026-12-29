import { Migration } from '@mikro-orm/migrations'

export class Migration20261217140000_security_verified_device extends Migration {
  override up(): void {
    this.addSql('alter table "security_sign_in_mfa_receipts" add column "verified_device" jsonb null;')
  }

  override down(): void {
    this.addSql('alter table "security_sign_in_mfa_receipts" drop column "verified_device";')
  }
}
