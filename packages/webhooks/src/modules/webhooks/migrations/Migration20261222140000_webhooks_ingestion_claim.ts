import { Migration } from '@mikro-orm/migrations'

export class Migration20261222140000_webhooks_ingestion_claim extends Migration {
  override name = 'Migration20261222140000_webhooks_ingestion_claim'

  override up(): void {
    this.addSql(
      'alter table "webhook_ingestions" add column if not exists "processing_claim_token" uuid null, add column if not exists "processing_claim_expires_at" timestamptz null;',
    )
  }

  override down(): void {
    this.addSql(
      'alter table "webhook_ingestions" drop column if exists "processing_claim_token", drop column if exists "processing_claim_expires_at";',
    )
  }
}
