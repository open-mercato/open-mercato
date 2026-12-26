import { Migration } from '@mikro-orm/migrations'

// #14136. Presence-guard cold probes on `sync_external_id_mappings` filter by
// `(organization_id, tenant_id, deleted_at is null)` with `limit 1`. Existing
// indexes lead with `internal_entity_type` or `integration_id`, so under
// multi-tenant noisy-neighbor load a cold probe on an empty scope would fall
// back to a sequential scan.
//
// Built CONCURRENTLY to avoid write-locking `sync_external_id_mappings`, so
// isTransactional() => false, and dropped first so a retried build recovers
// from any INVALID stub left by an interrupted run.
export class Migration20261223220000_integrations extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void | Promise<void> {
    this.addSql('drop index concurrently if exists "sync_external_id_mappings_org_tenant_idx";')
    this.addSql(
      'create index concurrently "sync_external_id_mappings_org_tenant_idx" on "sync_external_id_mappings" ("organization_id", "tenant_id");',
    )
  }

  override down(): void | Promise<void> {
    this.addSql('drop index concurrently if exists "sync_external_id_mappings_org_tenant_idx";')
  }
}
