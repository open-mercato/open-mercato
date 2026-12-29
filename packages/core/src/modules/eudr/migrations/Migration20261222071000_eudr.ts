import { Migration } from '@mikro-orm/migrations'

export class Migration20261222071000_eudr extends Migration {
  override up(): void {
    this.addSql('alter table "eudr_due_diligence_statements" add column "filed_document_ids" jsonb null, add column "filed_packet" text null, add column "filed_risk" jsonb null;')
    this.addSql('alter table "eudr_risk_assessments" add column "evidence_digest" text null;')
  }

  override down(): void {
    this.addSql('alter table "eudr_risk_assessments" drop column "evidence_digest";')
    this.addSql('alter table "eudr_due_diligence_statements" drop column "filed_document_ids", drop column "filed_packet", drop column "filed_risk";')
  }
}
