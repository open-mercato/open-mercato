import { Migration } from '@mikro-orm/migrations';

// #13708. Partial active-row index for refreshCoverageCounts (`query_index/lib/coverage.ts`),
// which counts active indexed rows by (entity_type, tenant_id[, organization_id]) with
// deleted_at IS NULL. Ordering columns (entity_type, tenant_id, organization_id) lets a
// single narrow index answer both tenant-wide and tenant+org-scoped coverage counts via an
// Index Only Scan instead of scanning the full entity_indexes heap.
//
// entity_indexes is high-churn, so the index is built CONCURRENTLY to avoid blocking writes
// (`isTransactional() => false`). Drop first so retrying an interrupted concurrent build
// removes PostgreSQL's INVALID index stub instead of letting IF NOT EXISTS accept it.
export class Migration20261221200500_query_index extends Migration {

  override isTransactional(): boolean {
    return false;
  }

  override up(): void | Promise<void> {
    this.addSql(`drop index concurrently if exists "entity_indexes_type_tenant_org_active_idx";`);
    this.addSql(`create index concurrently "entity_indexes_type_tenant_org_active_idx" on "entity_indexes" ("entity_type", "tenant_id", "organization_id") where "deleted_at" is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index concurrently if exists "entity_indexes_type_tenant_org_active_idx";`);
  }

}
