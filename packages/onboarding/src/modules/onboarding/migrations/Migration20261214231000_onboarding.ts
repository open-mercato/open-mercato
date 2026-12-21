import { Migration } from '@mikro-orm/migrations'

// Operational retention prunes pending and expired onboarding_requests installation-wide
// by expires_at while leaving completed and processing rows untouched. Build a partial
// index concurrently without blocking signup writes. Drop first so retrying a failed
// concurrent build clears any INVALID index stub left by PostgreSQL.
export class Migration20261214231000_onboarding extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    this.addSql('drop index concurrently if exists "onboarding_requests_retention_expires_at_idx";')
    this.addSql(
      `create index concurrently "onboarding_requests_retention_expires_at_idx" on "onboarding_requests" ("expires_at") where "status" in ('pending', 'expired');`,
    )
  }

  override down(): void {
    this.addSql('drop index concurrently if exists "onboarding_requests_retention_expires_at_idx";')
  }
}
