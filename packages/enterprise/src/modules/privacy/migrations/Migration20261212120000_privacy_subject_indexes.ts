import { Migration } from '@mikro-orm/migrations'

export class Migration20261212120000_privacy_subject_indexes extends Migration {
  override name = 'Migration20261212120000'

  override async up(): Promise<void> {
    this.addSql('create index if not exists "privacy_requests_tenant_requester_idx" on "privacy_requests" ("tenant_id", "requester_actor_id", "id");')
    this.addSql('create index if not exists "privacy_requests_tenant_recorder_idx" on "privacy_requests" ("tenant_id", "recorded_by_user_id", "id");')
    this.addSql('create index if not exists "privacy_requests_tenant_verifier_idx" on "privacy_requests" ("tenant_id", "verified_by_user_id", "id");')
    this.addSql('create index if not exists "privacy_requests_encrypted_links_idx" on "privacy_requests" ("tenant_id", "id") where "deleted_at" is null and ("candidate_subject" is not null or "verified_subject" is not null);')
  }

  override async down(): Promise<void> {
    this.addSql('drop index if exists "privacy_requests_encrypted_links_idx";')
    this.addSql('drop index if exists "privacy_requests_tenant_verifier_idx";')
    this.addSql('drop index if exists "privacy_requests_tenant_recorder_idx";')
    this.addSql('drop index if exists "privacy_requests_tenant_requester_idx";')
  }
}
