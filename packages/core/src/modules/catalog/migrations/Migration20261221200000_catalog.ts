import { Migration } from '@mikro-orm/migrations'

// #13706. Offer-scoped price lookups (`GET /api/catalog/offers` decoration and
// `GET /api/catalog/prices?offerId=...`) filter catalog_product_variant_prices
// by (offer_id, organization_id, tenant_id). PostgreSQL does not auto-index FK
// columns, so those queries ran sequential scans across all price rows.
//
// Built CONCURRENTLY to avoid write-locking catalog_product_variant_prices
// during index creation, so isTransactional() => false, and dropped first so a
// retried build replaces any INVALID stub left by an interrupted run.
export class Migration20261221200000_catalog extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void | Promise<void> {
    this.addSql('drop index concurrently if exists "catalog_product_variant_prices_offer_scope_idx";')
    this.addSql(
      'create index concurrently "catalog_product_variant_prices_offer_scope_idx" on "catalog_product_variant_prices" ("offer_id", "organization_id", "tenant_id") where "offer_id" is not null;',
    )
  }

  override down(): void | Promise<void> {
    this.addSql('drop index concurrently if exists "catalog_product_variant_prices_offer_scope_idx";')
  }
}
