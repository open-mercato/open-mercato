import { Migration } from '@mikro-orm/migrations'

export class Migration20261217103000_auth extends Migration {
  override up(): void {
    this.addSql('alter table "consent_events" add column "label_key" text null;')
    this.addSql('alter table "consent_events" add column "label_hash" text null;')
  }

  override down(): void {
    this.addSql('alter table "consent_events" drop column "label_key";')
    this.addSql('alter table "consent_events" drop column "label_hash";')
  }
}
