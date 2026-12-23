import { Migration } from '@mikro-orm/migrations'

// #11485 / #10945. Deal-scoped interaction lookups (open-interaction counts in
// the deal pipeline-state enricher, the deal activity list) filter
// customer_interactions by deal_id, and the deals map filters
// customer_addresses by latitude/longitude; neither had a usable index, so
// both ran sequential scans on every deals list, summary, kanban and map request.
//
// Built CONCURRENTLY because both tables take writes during normal CRM use, so
// isTransactional() => false, and dropped first so a retried build replaces an
// INVALID stub left by an interrupted run.
export class Migration20261204120000_customers extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void {
    this.addSql('drop index concurrently if exists "customer_interactions_deal_idx";')
    this.addSql('create index concurrently "customer_interactions_deal_idx" on "customer_interactions" ("tenant_id", "organization_id", "deal_id") where "deal_id" is not null and "deleted_at" is null;')
    this.addSql('drop index concurrently if exists "customer_addresses_located_idx";')
    this.addSql('create index concurrently "customer_addresses_located_idx" on "customer_addresses" ("tenant_id", "organization_id", "entity_id") where "latitude" is not null and "longitude" is not null;')
  }

  override down(): void {
    this.addSql('drop index concurrently if exists "customer_addresses_located_idx";')
    this.addSql('drop index concurrently if exists "customer_interactions_deal_idx";')
  }
}
