import { Migration } from '@mikro-orm/migrations'

// #14358. Catalog list and price list queries sorting by title, sku, or updated_at
// (and filtering prices by currency_code and price_kind_id) lacked composite indexes
// on catalog_products and catalog_product_variant_prices, causing large external
// merge sort spills on Tier L datasets.
//
// Built CONCURRENTLY to avoid write-locking hot catalog tables during deployment,
// so isTransactional() => false, and dropped first so a retried build replaces any
// INVALID stub left by an interrupted concurrent run.
export class Migration20261225183000_catalog extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void | Promise<void> {
    this.addSql('drop index concurrently if exists "catalog_products_scope_title_idx";')
    this.addSql(
      'create index concurrently "catalog_products_scope_title_idx" on "catalog_products" ("tenant_id", "organization_id", "title", "id") where "deleted_at" is null;',
    )

    this.addSql('drop index concurrently if exists "catalog_products_scope_sku_idx";')
    this.addSql(
      'create index concurrently "catalog_products_scope_sku_idx" on "catalog_products" ("tenant_id", "organization_id", "sku", "id") where "deleted_at" is null;',
    )

    this.addSql('drop index concurrently if exists "catalog_products_scope_updated_at_idx";')
    this.addSql(
      'create index concurrently "catalog_products_scope_updated_at_idx" on "catalog_products" ("tenant_id", "organization_id", "updated_at" desc, "id") where "deleted_at" is null;',
    )

    this.addSql('drop index concurrently if exists "catalog_product_variant_prices_scope_filter_sort_idx";')
    this.addSql(
      'create index concurrently "catalog_product_variant_prices_scope_filter_sort_idx" on "catalog_product_variant_prices" ("tenant_id", "organization_id", "currency_code", "price_kind_id", "updated_at" desc, "id");',
    )

    this.addSql('drop index concurrently if exists "catalog_product_variant_prices_scope_updated_at_idx";')
    this.addSql(
      'create index concurrently "catalog_product_variant_prices_scope_updated_at_idx" on "catalog_product_variant_prices" ("tenant_id", "organization_id", "updated_at" desc, "id");',
    )
  }

  override down(): void | Promise<void> {
    this.addSql('drop index concurrently if exists "catalog_product_variant_prices_scope_updated_at_idx";')
    this.addSql('drop index concurrently if exists "catalog_product_variant_prices_scope_filter_sort_idx";')
    this.addSql('drop index concurrently if exists "catalog_products_scope_updated_at_idx";')
    this.addSql('drop index concurrently if exists "catalog_products_scope_sku_idx";')
    this.addSql('drop index concurrently if exists "catalog_products_scope_title_idx";')
  }
}
