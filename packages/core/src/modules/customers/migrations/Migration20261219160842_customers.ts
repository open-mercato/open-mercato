import { Migration } from '@mikro-orm/migrations';

// #7700. Latest-contact lookups probe one parent at a time, newest completed
// call/email/meeting first, so each parent kind gets a matching partial index.
//
// Built CONCURRENTLY because customer_interactions takes writes during normal
// CRM use, so isTransactional() => false, and dropped first so a retried build
// replaces an INVALID stub left by an interrupted run.
export class Migration20261219160842_customers extends Migration {

  override name = 'Migration20261219160842';

  override isTransactional(): boolean {
    return false
  }

  override up(): void | Promise<void> {
    this.addSql(`drop index concurrently if exists "customer_interactions_deal_last_contact_idx";`);
    this.addSql(`create index concurrently "customer_interactions_deal_last_contact_idx" on "customer_interactions" ("tenant_id", "organization_id", "deal_id", "occurred_at" desc) where "deleted_at" is null and "occurred_at" is not null and "status" in ('done', 'completed') and "interaction_type" in ('call', 'email', 'meeting') and "deal_id" is not null;`);
    this.addSql(`drop index concurrently if exists "customer_interactions_entity_last_contact_idx";`);
    this.addSql(`create index concurrently "customer_interactions_entity_last_contact_idx" on "customer_interactions" ("tenant_id", "organization_id", "entity_id", "occurred_at" desc) where "deleted_at" is null and "occurred_at" is not null and "status" in ('done', 'completed') and "interaction_type" in ('call', 'email', 'meeting');`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index concurrently if exists "customer_interactions_entity_last_contact_idx";`);
    this.addSql(`drop index concurrently if exists "customer_interactions_deal_last_contact_idx";`);
  }

}
