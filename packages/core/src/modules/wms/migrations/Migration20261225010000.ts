import { Migration } from '@mikro-orm/migrations'

// #14320. Hot org-scoped WMS queries on movements, balances, lots, and reservations
// fell back to sequential or skip-prefix index scans due to missing partial composite
// indexes. Built CONCURRENTLY to avoid write-locking hot WMS tables during deployment,
// so isTransactional() => false, and dropped first so a retried build replaces any
// INVALID stub left by an interrupted concurrent run.
export class Migration20261225010000_wms extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void | Promise<void> {
    this.addSql('drop index concurrently if exists "wms_inventory_movements_org_performed_at_idx";')
    this.addSql(
      'create index concurrently "wms_inventory_movements_org_performed_at_idx" on "wms_inventory_movements" ("organization_id", "performed_at" desc) where deleted_at is null;',
    )

    this.addSql('drop index concurrently if exists "wms_inventory_movements_org_location_from_performed_idx";')
    this.addSql(
      'create index concurrently "wms_inventory_movements_org_location_from_performed_idx" on "wms_inventory_movements" ("organization_id", "location_from_id", "performed_at" desc) where location_from_id is not null and deleted_at is null;',
    )

    this.addSql('drop index concurrently if exists "wms_inventory_movements_org_location_to_performed_idx";')
    this.addSql(
      'create index concurrently "wms_inventory_movements_org_location_to_performed_idx" on "wms_inventory_movements" ("organization_id", "location_to_id", "performed_at" desc) where location_to_id is not null and deleted_at is null;',
    )

    this.addSql('drop index concurrently if exists "wms_inventory_balances_org_variant_idx";')
    this.addSql(
      'create index concurrently "wms_inventory_balances_org_variant_idx" on "wms_inventory_balances" ("organization_id", "catalog_variant_id") where deleted_at is null;',
    )

    this.addSql('drop index concurrently if exists "wms_inventory_lots_org_status_expires_idx";')
    this.addSql(
      'create index concurrently "wms_inventory_lots_org_status_expires_idx" on "wms_inventory_lots" ("organization_id", "status", "expires_at") where deleted_at is null and expires_at is not null;',
    )

    this.addSql('drop index concurrently if exists "wms_inventory_reservations_org_status_created_idx";')
    this.addSql(
      'create index concurrently "wms_inventory_reservations_org_status_created_idx" on "wms_inventory_reservations" ("organization_id", "status", "created_at") where deleted_at is null;',
    )
  }

  override down(): void | Promise<void> {
    this.addSql('drop index concurrently if exists "wms_inventory_reservations_org_status_created_idx";')
    this.addSql('drop index concurrently if exists "wms_inventory_lots_org_status_expires_idx";')
    this.addSql('drop index concurrently if exists "wms_inventory_balances_org_variant_idx";')
    this.addSql('drop index concurrently if exists "wms_inventory_movements_org_location_to_performed_idx";')
    this.addSql('drop index concurrently if exists "wms_inventory_movements_org_location_from_performed_idx";')
    this.addSql('drop index concurrently if exists "wms_inventory_movements_org_performed_at_idx";')
  }
}
