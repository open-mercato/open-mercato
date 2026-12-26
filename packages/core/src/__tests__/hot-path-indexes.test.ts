import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { SHADOW_INDEX_SPECS } from '../modules/query_index/lib/search-tokens-backfill'

/**
 * Hot-path index guard (#2966).
 *
 * Two of the platform's hottest read paths used to run sequential scans:
 * TokenSearchStrategy filters search_tokens by (token_hash IN ..., tenant_id)
 * on every keystroke, and RBAC scans user_roles by user_id on every ACL cache
 * miss and by role_id on user-list/role-mutation paths — Postgres does not
 * auto-index FK columns.
 *
 * This test pins the fix at all three declaration sites so a refactor cannot
 * silently drop one of them: the entity `@Index` decorator, the migration SQL,
 * and the module's `.snapshot-open-mercato.json` (which keeps `yarn db:generate`
 * from re-emitting the diff).
 */

const modulesRoot = join(__dirname, '..', 'modules')

function readEntities(module: string): string {
  return readFileSync(join(modulesRoot, module, 'data', 'entities.ts'), 'utf8')
}

function readSnapshotIndexNames(module: string, table: string): string[] {
  const snapshotPath = join(modulesRoot, module, 'migrations', '.snapshot-open-mercato.json')
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
    tables: Array<{ name: string; indexes: Array<{ keyName: string }> }>
  }
  const tableSnapshot = snapshot.tables.find((candidate) => candidate.name === table)
  expect(tableSnapshot).toBeDefined()
  return tableSnapshot!.indexes.map((index) => index.keyName)
}

function readAllMigrationSql(module: string): string {
  const migrationsDir = join(modulesRoot, module, 'migrations')
  return readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.ts'))
    .map((file) => readFileSync(join(migrationsDir, file), 'utf8'))
    .join('\n')
}

describe('hot-path indexes (#2966)', () => {
  describe('search_tokens compact covering, entity, and presence indexes (#2966, #11826, #11831)', () => {
    it('exports SearchToken as a plain non-ORM descriptor class and registers physical tables in database.ts', () => {
      const source = readEntities('query_index')
      expect(source).toContain('export class SearchToken {')
      expect(source).not.toMatch(/@Entity\(\{\s*tableName:\s*'search_tokens'\s*\}\)/)
      const databaseSource = readFileSync(join(modulesRoot, 'query_index', 'database.ts'), 'utf8')
      expect(databaseSource).toContain("table: 'search_tokens'")
      expect(databaseSource).toContain("table: 'search_tokens_v2'")
      expect(databaseSource).toContain("table: 'search_tokens_legacy'")
    })

    it('creates the compact covering lookup, narrow entity, and compact presence indexes in the query_index migration', () => {
      const sql = readAllMigrationSql('query_index')
      expect(sql).toContain('create index "search_tokens_covering_lookup_idx"')
      expect(sql).toContain('on "search_tokens" ("tenant_id", "token_hash", "entity_type", "field", "organization_id")')
      expect(sql).toContain('include ("entity_id")')
      expect(sql).toContain('create index "search_tokens_entity_idx"')
      expect(sql).toContain('on "search_tokens" ("entity_type", "entity_id")')
      expect(sql).toContain('create index "search_tokens_presence_idx"')
      expect(sql).toContain('on "search_tokens" ("entity_type", "tenant_id", "organization_id")')
    })

    it('keeps SHADOW_INDEX_SPECS in strict parity with Migration20261208000000', () => {
      const migrationSource = readFileSync(
        join(modulesRoot, 'query_index', 'migrations', 'Migration20261208000000_query_index_compact_search_tokens.ts'),
        'utf8',
      )
      const normalizeSql = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase()

      const canonicalMatches = Array.from(
        migrationSource.matchAll(
          /create index(?:\s+if not exists)?\s+"([^"]+)"\s+on\s+"search_tokens"\s+([^;]+);/gi,
        ),
      )
      // All three compact creation branches (idempotent compact, fresh table, empty replace) emit the canonical indexes.
      expect(canonicalMatches.length).toBe(SHADOW_INDEX_SPECS.length * 3)

      const definitionsByCanonicalName = new Map<string, Set<string>>()
      for (const match of canonicalMatches) {
        const indexName = match[1]!
        const def = normalizeSql(match[2]!)
        const defs = definitionsByCanonicalName.get(indexName) ?? new Set<string>()
        defs.add(def)
        definitionsByCanonicalName.set(indexName, defs)
      }

      const expectedCanonicalNames = SHADOW_INDEX_SPECS.map((spec) => spec.canonicalName).sort()
      expect(Array.from(definitionsByCanonicalName.keys()).sort()).toEqual(expectedCanonicalNames)

      for (const spec of SHADOW_INDEX_SPECS) {
        expect(Array.from(definitionsByCanonicalName.get(spec.canonicalName) ?? [])).toEqual([
          normalizeSql(spec.definition),
        ])
      }

      const shadowMatches = Array.from(
        migrationSource.matchAll(
          /create index(?:\s+if not exists)?\s+"([^"]+)"\s+on\s+"search_tokens_v2"\s+([^;]+);/gi,
        ),
      )
      expect(shadowMatches.length).toBeGreaterThanOrEqual(1)
      for (const match of shadowMatches) {
        const shadowName = match[1]!
        const def = normalizeSql(match[2]!)
        const spec = SHADOW_INDEX_SPECS.find((entry) => entry.shadowName === shadowName)
        expect(spec).toBeDefined()
        expect(def).toBe(normalizeSql(spec!.definition))
      }
    })

    it('records the new dictionary and backfill-state tables (and not non-ORM search_tokens) in the query_index schema snapshot', () => {
      const snapshotPath = join(modulesRoot, 'query_index', 'migrations', '.snapshot-open-mercato.json')
      const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
        tables: Array<{ name: string; indexes: Array<{ keyName: string }> }>
      }
      expect(snapshot.tables.find((table) => table.name === 'search_tokens')).toBeUndefined()
      expect(readSnapshotIndexNames('query_index', 'search_token_entity_types')).toContain(
        'search_token_entity_types_name_unique',
      )
      expect(readSnapshotIndexNames('query_index', 'search_token_fields')).toContain(
        'search_token_fields_name_unique',
      )
      expect(readSnapshotIndexNames('query_index', 'search_token_backfill_state')).toContain(
        'search_token_backfill_state_scope_key_unique',
      )
    })
  })

  describe('user_roles (user_id) and (role_id)', () => {
    it('declares both FK indexes on the UserRole entity', () => {
      const source = readEntities('auth')
      expect(source).toContain("@Index({ name: 'user_roles_user_id_idx', properties: ['user'] })")
      expect(source).toContain("@Index({ name: 'user_roles_role_id_idx', properties: ['role'] })")
    })

    it('creates both indexes in an auth migration', () => {
      const sql = readAllMigrationSql('auth')
      expect(sql).toContain('create index if not exists "user_roles_user_id_idx" on "user_roles" ("user_id")')
      expect(sql).toContain('create index if not exists "user_roles_role_id_idx" on "user_roles" ("role_id")')
    })

    it('records both indexes in the auth schema snapshot', () => {
      const indexNames = readSnapshotIndexNames('auth', 'user_roles')
      expect(indexNames).toContain('user_roles_user_id_idx')
      expect(indexNames).toContain('user_roles_role_id_idx')
    })
  })

  /**
   * sales_notes (context_id) and sales_document_addresses (document_id), plus
   * the order_id / quote_id FK columns on both.
   *
   * Every read of these tables filters by document context, never by scope
   * alone: loadOrderSnapshot / loadQuoteSnapshot (sales/commands/documents.ts)
   * fetch both in the same Promise.all, and the command bus runs them around
   * every command via prepare() / captureAfter(). The lone
   * (organization_id, tenant_id) index matches every row on a
   * single-organization deployment, so the planner discarded it and scanned.
   * The order_id / quote_id indexes cover the `on delete set null` child side,
   * which Postgres does not index automatically.
   */
  describe('sales_notes and sales_document_addresses document indexes', () => {
    it('declares the context and FK indexes on the SalesNote entity', () => {
      const source = readEntities('sales')
      expect(source).toContain("@Index({ name: 'sales_notes_context_idx', properties: ['contextId'] })")
      expect(source).toContain("@Index({ name: 'sales_notes_order_idx', properties: ['order'] })")
      expect(source).toContain("@Index({ name: 'sales_notes_quote_idx', properties: ['quote'] })")
    })

    it('declares the document and FK indexes on the SalesDocumentAddress entity', () => {
      const source = readEntities('sales')
      expect(source).toContain(
        "@Index({ name: 'sales_document_addresses_document_idx', properties: ['documentId'] })",
      )
      expect(source).toContain("@Index({ name: 'sales_document_addresses_order_idx', properties: ['order'] })")
      expect(source).toContain("@Index({ name: 'sales_document_addresses_quote_idx', properties: ['quote'] })")
    })

    it('creates all six indexes concurrently in a sales migration', () => {
      const sql = readAllMigrationSql('sales')
      expect(sql).toContain('create index concurrently "sales_notes_context_idx" on "sales_notes" ("context_id")')
      expect(sql).toContain('create index concurrently "sales_notes_order_idx" on "sales_notes" ("order_id")')
      expect(sql).toContain('create index concurrently "sales_notes_quote_idx" on "sales_notes" ("quote_id")')
      expect(sql).toContain(
        'create index concurrently "sales_document_addresses_document_idx" on "sales_document_addresses" ("document_id")',
      )
      expect(sql).toContain(
        'create index concurrently "sales_document_addresses_order_idx" on "sales_document_addresses" ("order_id")',
      )
      expect(sql).toContain(
        'create index concurrently "sales_document_addresses_quote_idx" on "sales_document_addresses" ("quote_id")',
      )
    })

    it('records all six indexes in the sales schema snapshot', () => {
      expect(readSnapshotIndexNames('sales', 'sales_notes')).toEqual(
        expect.arrayContaining(['sales_notes_context_idx', 'sales_notes_order_idx', 'sales_notes_quote_idx']),
      )
      expect(readSnapshotIndexNames('sales', 'sales_document_addresses')).toEqual(
        expect.arrayContaining([
          'sales_document_addresses_document_idx',
          'sales_document_addresses_order_idx',
          'sales_document_addresses_quote_idx',
        ]),
      )
    })
  })

  /**
   * customer_interactions (deal_id) and located customer_addresses (#11485, #10945).
   *
   * The deal pipeline-state enricher counts open interactions per deal and the
   * deal activity list filters by deal_id on every deals list, summary and
   * kanban request; the deals map joins deal contacts to addresses that have
   * coordinates. Without these partial indexes both ran sequential scans.
   */
  describe('customer_interactions deal and customer_addresses located indexes', () => {
    it('declares both partial indexes on the customers entities', () => {
      const source = readEntities('customers')
      expect(source).toContain(
        'create index "customer_interactions_deal_idx" on "customer_interactions" ("tenant_id", "organization_id", "deal_id") where "deal_id" is not null and "deleted_at" is null',
      )
      expect(source).toContain(
        'create index "customer_addresses_located_idx" on "customer_addresses" ("tenant_id", "organization_id", "entity_id") where "latitude" is not null and "longitude" is not null',
      )
    })

    it('creates both indexes concurrently in a customers migration', () => {
      const sql = readAllMigrationSql('customers')
      expect(sql).toContain(
        'create index concurrently "customer_interactions_deal_idx" on "customer_interactions" ("tenant_id", "organization_id", "deal_id") where "deal_id" is not null and "deleted_at" is null',
      )
      expect(sql).toContain(
        'create index concurrently "customer_addresses_located_idx" on "customer_addresses" ("tenant_id", "organization_id", "entity_id") where "latitude" is not null and "longitude" is not null',
      )
    })

    it('records both indexes in the customers schema snapshot', () => {
      expect(readSnapshotIndexNames('customers', 'customer_interactions')).toContain('customer_interactions_deal_idx')
      expect(readSnapshotIndexNames('customers', 'customer_addresses')).toContain('customer_addresses_located_idx')
    })
  })

  describe('catalog_product_variant_prices row narrowing (pricing-engine Phase 2b)', () => {
    const indexNames = [
      'catalog_product_variant_prices_customer_idx',
      'catalog_product_variant_prices_customer_group_idx',
      'catalog_product_variant_prices_product_lookup_idx',
    ]

    it('declares every index on the CatalogProductPrice entity', () => {
      const source = readEntities('catalog')
      for (const name of indexNames) {
        expect(source).toContain(`name: '${name}'`)
      }
    })

    it('creates every index concurrently in a catalog migration', () => {
      const sql = readAllMigrationSql('catalog')
      expect(sql).toContain('create index concurrently "${index.name}" on "catalog_product_variant_prices"')
      for (const name of indexNames) {
        expect(sql).toContain(`name: '${name}'`)
      }
      expect(sql).not.toMatch(/catalog_product_variant_prices[^\n]*deleted_at/)
    })

    it('records every index in the catalog schema snapshot', () => {
      expect(readSnapshotIndexNames('catalog', 'catalog_product_variant_prices')).toEqual(
        expect.arrayContaining(indexNames),
      )
    })
  })

  describe('entity_indexes active coverage partial index (#13708)', () => {
    const indexName = 'entity_indexes_type_tenant_org_active_idx'

    it('declares the partial active index on the EntityIndexRow entity', () => {
      const source = readEntities('query_index')
      expect(source).toContain(
        `create index "${indexName}" on "entity_indexes" ("entity_type", "tenant_id", "organization_id") where "deleted_at" is null`,
      )
    })

    it('creates the partial active index concurrently in a query_index migration', () => {
      const sql = readAllMigrationSql('query_index')
      expect(sql).toContain(
        `create index concurrently "${indexName}" on "entity_indexes" ("entity_type", "tenant_id", "organization_id") where "deleted_at" is null`,
      )
    })

    it('records the partial active index in the query_index schema snapshot', () => {
      expect(readSnapshotIndexNames('query_index', 'entity_indexes')).toContain(indexName)
    })
  })

  /**
   * catalog_product_variant_prices (offer_id, organization_id, tenant_id) (#13706).
   *
   * `GET /api/catalog/offers` decorates listed offers by querying
   * `CatalogProductPrice` with `offer_id IN (...)` and `GET /api/catalog/prices?offerId=...`
   * filters by `offer_id = ...`. Without a partial index leading with `offer_id`,
   * both queries scan the full `catalog_product_variant_prices` table.
   */
  describe('catalog_product_variant_prices offer_id lookup (#13706)', () => {
    const indexName = 'catalog_product_variant_prices_offer_scope_idx'
    const expectedExpression =
      'create index "catalog_product_variant_prices_offer_scope_idx" on "catalog_product_variant_prices" ("offer_id", "organization_id", "tenant_id") where "offer_id" is not null'

    it('declares the partial composite offer_id index on CatalogProductPrice', () => {
      const source = readEntities('catalog')
      expect(source).toContain(`name: '${indexName}'`)
      expect(source).toContain(expectedExpression)
    })

    it('creates the partial offer_id index concurrently in a catalog migration', () => {
      const sql = readAllMigrationSql('catalog')
      expect(sql).toContain(
        `create index concurrently "${indexName}" on "catalog_product_variant_prices" ("offer_id", "organization_id", "tenant_id") where "offer_id" is not null`,
      )
    })

    it('records the partial offer_id index in the catalog schema snapshot', () => {
      expect(readSnapshotIndexNames('catalog', 'catalog_product_variant_prices')).toContain(indexName)
    })
  })

  /**
   * sales_orders channel_id and order_number trigram lookups (#14070).
   *
   * Sales order list/count queries filter by (organization_id, tenant_id, channel_id)
   * with deleted_at IS NULL and search by leading-wildcard `order_number ILIKE '%...%'`.
   * Without these partial indexes, both queries scan the entire tenant/org partition via
   * sales_orders_org_tenant_idx.
   */
  describe('sales_orders channel_id and order_number trigram lookups (#14070)', () => {
    const channelIndexName = 'sales_orders_channel_scope_idx'
    const orderNumberIndexName = 'sales_orders_order_number_trgm_idx'
    const expectedChannelExpression =
      'create index "sales_orders_channel_scope_idx" on "sales_orders" ("organization_id", "tenant_id", "channel_id") where "channel_id" is not null and "deleted_at" is null'

    it('declares the partial channel_id index on SalesOrder and keeps the pg_trgm index migration-only', () => {
      const source = readEntities('sales')
      expect(source).toContain(`name: '${channelIndexName}'`)
      expect(source).toContain(expectedChannelExpression)
      expect(source).not.toContain(`name: '${orderNumberIndexName}'`)
      expect(source).not.toContain('using gin ("order_number" gin_trgm_ops)')
    })

    it('creates both partial indexes concurrently in a sales migration', () => {
      const sql = readAllMigrationSql('sales')
      expect(sql).toContain(
        `create index concurrently "\${SALES_ORDERS_CHANNEL_SCOPE_INDEX}" on "sales_orders" ("organization_id", "tenant_id", "channel_id") where "channel_id" is not null and "deleted_at" is null`,
      )
      expect(sql).toContain(
        `create index concurrently "\${SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX}" on "sales_orders" using gin ("order_number" gin_trgm_ops) where "deleted_at" is null`,
      )
      expect(sql).toContain(`export const SALES_ORDERS_CHANNEL_SCOPE_INDEX = '${channelIndexName}'`)
      expect(sql).toContain(`export const SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX = '${orderNumberIndexName}'`)
    })

    it('records the partial channel_id index in the sales schema snapshot while keeping the pg_trgm index migration-only', () => {
      const snapshotIndexes = readSnapshotIndexNames('sales', 'sales_orders')
      expect(snapshotIndexes).toContain(channelIndexName)
      expect(snapshotIndexes).not.toContain(orderNumberIndexName)
    })
  })

  /**
   * WMS movements, balances, lots, and reservations partial composite indexes (#14320).
   *
   * Hot org-scoped queries on wms_inventory_movements, wms_inventory_balances,
   * wms_inventory_lots, and wms_inventory_reservations fell back to sequential or
   * skip-prefix scans when querying without warehouse_id or filtering by location,
   * status/expires_at, or status/created_at.
   */
  describe('wms partial composite indexes (#14320)', () => {
    const expectedIndexes = [
      {
        table: 'wms_inventory_movements',
        name: 'wms_inventory_movements_org_performed_at_idx',
        entityExpression:
          'create index "wms_inventory_movements_org_performed_at_idx" on "wms_inventory_movements" ("organization_id", "performed_at" desc) where deleted_at is null',
        migrationSql:
          'create index concurrently "wms_inventory_movements_org_performed_at_idx" on "wms_inventory_movements" ("organization_id", "performed_at" desc) where deleted_at is null',
      },
      {
        table: 'wms_inventory_movements',
        name: 'wms_inventory_movements_org_location_from_performed_idx',
        entityExpression:
          'create index "wms_inventory_movements_org_location_from_performed_idx" on "wms_inventory_movements" ("organization_id", "location_from_id", "performed_at" desc) where location_from_id is not null and deleted_at is null',
        migrationSql:
          'create index concurrently "wms_inventory_movements_org_location_from_performed_idx" on "wms_inventory_movements" ("organization_id", "location_from_id", "performed_at" desc) where location_from_id is not null and deleted_at is null',
      },
      {
        table: 'wms_inventory_movements',
        name: 'wms_inventory_movements_org_location_to_performed_idx',
        entityExpression:
          'create index "wms_inventory_movements_org_location_to_performed_idx" on "wms_inventory_movements" ("organization_id", "location_to_id", "performed_at" desc) where location_to_id is not null and deleted_at is null',
        migrationSql:
          'create index concurrently "wms_inventory_movements_org_location_to_performed_idx" on "wms_inventory_movements" ("organization_id", "location_to_id", "performed_at" desc) where location_to_id is not null and deleted_at is null',
      },
      {
        table: 'wms_inventory_balances',
        name: 'wms_inventory_balances_org_variant_idx',
        entityExpression:
          'create index "wms_inventory_balances_org_variant_idx" on "wms_inventory_balances" ("organization_id", "catalog_variant_id") where deleted_at is null',
        migrationSql:
          'create index concurrently "wms_inventory_balances_org_variant_idx" on "wms_inventory_balances" ("organization_id", "catalog_variant_id") where deleted_at is null',
      },
      {
        table: 'wms_inventory_lots',
        name: 'wms_inventory_lots_org_status_expires_idx',
        entityExpression:
          'create index "wms_inventory_lots_org_status_expires_idx" on "wms_inventory_lots" ("organization_id", "status", "expires_at") where deleted_at is null and expires_at is not null',
        migrationSql:
          'create index concurrently "wms_inventory_lots_org_status_expires_idx" on "wms_inventory_lots" ("organization_id", "status", "expires_at") where deleted_at is null and expires_at is not null',
      },
      {
        table: 'wms_inventory_reservations',
        name: 'wms_inventory_reservations_org_status_created_idx',
        entityExpression:
          'create index "wms_inventory_reservations_org_status_created_idx" on "wms_inventory_reservations" ("organization_id", "status", "created_at") where deleted_at is null',
        migrationSql:
          'create index concurrently "wms_inventory_reservations_org_status_created_idx" on "wms_inventory_reservations" ("organization_id", "status", "created_at") where deleted_at is null',
      },
    ] as const

    it('declares all six partial composite indexes on the WMS entities', () => {
      const source = readEntities('wms')
      for (const idx of expectedIndexes) {
        expect(source).toContain(`name: '${idx.name}'`)
        expect(source).toContain(idx.entityExpression)
      }
    })

    it('creates all six partial composite indexes concurrently in a WMS migration', () => {
      const sql = readAllMigrationSql('wms')
      for (const idx of expectedIndexes) {
        expect(sql).toContain(idx.migrationSql)
      }
    })

    it('records all six partial composite indexes in the WMS schema snapshot', () => {
      for (const idx of expectedIndexes) {
        expect(readSnapshotIndexNames('wms', idx.table)).toContain(idx.name)
      }
    })
  })

  /**
   * catalog_products and catalog_product_variant_prices sort/filter composite indexes (#14358).
   *
   * Catalog list queries sorting by title, sku, or updated_at and price list queries
   * filtering/sorting by (currency_code, price_kind_id, updated_at desc) spilled heavily
   * to temp files on Tier L datasets without covering composite indexes.
   */
  describe('catalog_products and catalog_product_variant_prices sort and filter indexes (#14358)', () => {
    const expectedIndexes = [
      {
        table: 'catalog_products',
        name: 'catalog_products_scope_title_idx',
        entityExpression:
          'create index "catalog_products_scope_title_idx" on "catalog_products" ("tenant_id", "organization_id", "title", "id") where "deleted_at" is null',
        migrationSql:
          'create index concurrently "catalog_products_scope_title_idx" on "catalog_products" ("tenant_id", "organization_id", "title", "id") where "deleted_at" is null',
      },
      {
        table: 'catalog_products',
        name: 'catalog_products_scope_sku_idx',
        entityExpression:
          'create index "catalog_products_scope_sku_idx" on "catalog_products" ("tenant_id", "organization_id", "sku", "id") where "deleted_at" is null',
        migrationSql:
          'create index concurrently "catalog_products_scope_sku_idx" on "catalog_products" ("tenant_id", "organization_id", "sku", "id") where "deleted_at" is null',
      },
      {
        table: 'catalog_products',
        name: 'catalog_products_scope_updated_at_idx',
        entityExpression:
          'create index "catalog_products_scope_updated_at_idx" on "catalog_products" ("tenant_id", "organization_id", "updated_at" desc, "id") where "deleted_at" is null',
        migrationSql:
          'create index concurrently "catalog_products_scope_updated_at_idx" on "catalog_products" ("tenant_id", "organization_id", "updated_at" desc, "id") where "deleted_at" is null',
      },
      {
        table: 'catalog_product_variant_prices',
        name: 'catalog_product_variant_prices_scope_filter_sort_idx',
        entityExpression:
          'create index "catalog_product_variant_prices_scope_filter_sort_idx" on "catalog_product_variant_prices" ("tenant_id", "organization_id", "currency_code", "price_kind_id", "updated_at" desc, "id")',
        migrationSql:
          'create index concurrently "catalog_product_variant_prices_scope_filter_sort_idx" on "catalog_product_variant_prices" ("tenant_id", "organization_id", "currency_code", "price_kind_id", "updated_at" desc, "id")',
      },
      {
        table: 'catalog_product_variant_prices',
        name: 'catalog_product_variant_prices_scope_updated_at_idx',
        entityExpression:
          'create index "catalog_product_variant_prices_scope_updated_at_idx" on "catalog_product_variant_prices" ("tenant_id", "organization_id", "updated_at" desc, "id")',
        migrationSql:
          'create index concurrently "catalog_product_variant_prices_scope_updated_at_idx" on "catalog_product_variant_prices" ("tenant_id", "organization_id", "updated_at" desc, "id")',
      },
    ] as const

    it('declares all five composite indexes on CatalogProduct and CatalogProductPrice', () => {
      const source = readEntities('catalog')
      for (const idx of expectedIndexes) {
        expect(source).toContain(`name: '${idx.name}'`)
        expect(source).toContain(idx.entityExpression)
      }
    })

    it('creates all five composite indexes concurrently in a catalog migration', () => {
      const sql = readAllMigrationSql('catalog')
      for (const idx of expectedIndexes) {
        expect(sql).toContain(idx.migrationSql)
      }
      expect(sql).not.toMatch(/catalog_product_variant_prices[^\n]*deleted_at/)
    })

    it('records all five composite indexes in the catalog schema snapshot', () => {
      for (const idx of expectedIndexes) {
        expect(readSnapshotIndexNames('catalog', idx.table)).toContain(idx.name)
      }
    })
  })
})
