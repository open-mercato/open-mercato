import { Migration } from '@mikro-orm/migrations'

export class Migration20261217103000_onboarding extends Migration {
  override up(): void {
    this.addSql('alter table "onboarding_requests" add column "marketing_label_hash" text null;')
  }

  override down(): void {
    this.addSql('alter table "onboarding_requests" drop column "marketing_label_hash";')
  }
}
