import { sql } from 'kysely'
import { z } from 'zod'
import {
  computeReferenceFingerprint,
  loadUpstreamCatalog,
  type GuardResult,
  type LinkedReferencePool,
  type PerfSeedDb,
  type SeedScope,
} from '@open-mercato/shared/lib/perfSeed'
import type {
  LinkedOrderRef,
  LinkedVariantRef,
  WmsCatalogInputFlags,
  WmsLinkedPools,
} from './types'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IN_CLAUSE_CHUNK = 5_000

const catalogUpstreamSchema = z.object({
  tenantId: z.string().min(1),
  organizationId: z.string().min(1),
  suite: z.literal('catalog'),
  variants: z.object({
    ids: z.array(z.string()).optional(),
    byProduct: z.record(z.string(), z.array(z.string())).optional(),
  }),
}).passthrough()

const salesUpstreamSchema = z.object({
  tenantId: z.string().min(1),
  organizationId: z.string().min(1),
  suite: z.literal('sales'),
  orders: z.object({
    light: z.array(z.string()).optional(),
    medium: z.array(z.string()).optional(),
    heavy: z.array(z.string()).optional(),
    extreme: z.array(z.string()).optional(),
    hot: z.array(z.string()).optional(),
    recent: z.array(z.string()).optional(),
    byStatus: z.record(z.string(), z.array(z.string())).optional(),
    byChannel: z.record(z.string(), z.array(z.string())).optional(),
  }).passthrough(),
}).passthrough()

// Existing customers catalog.json omits `suite`, so validate people/companies shape directly.
const customersUpstreamSchema = z.object({
  tenantId: z.string().min(1),
  organizationId: z.string().min(1),
  people: z.record(z.string(), z.array(z.string())).optional(),
  companies: z.record(z.string(), z.array(z.string())).optional(),
}).passthrough().refine(
  (value) => Boolean(value.people || value.companies),
  { message: 'customers catalog must include people or companies bucket maps' },
)

function collectValidUuids(sources: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>()
  for (const list of sources) {
    if (!list) continue
    for (const raw of list) {
      if (typeof raw !== 'string') continue
      const trimmed = raw.trim().toLowerCase()
      if (UUID_REGEX.test(trimmed)) seen.add(trimmed)
    }
  }
  return Array.from(seen).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

export function extractCatalogVariantCandidateIds(catalog: z.infer<typeof catalogUpstreamSchema>): string[] {
  const byProductLists = catalog.variants.byProduct ? Object.values(catalog.variants.byProduct) : []
  return collectValidUuids([catalog.variants.ids, ...byProductLists])
}

export function extractSalesOrderCandidateIds(catalog: z.infer<typeof salesUpstreamSchema>): string[] {
  // Explicitly excludes orders.numbers and filters strictly to UUIDs
  const { orders } = catalog
  const byStatusLists = orders.byStatus ? Object.values(orders.byStatus) : []
  const byChannelLists = orders.byChannel ? Object.values(orders.byChannel) : []
  return collectValidUuids([
    orders.light,
    orders.medium,
    orders.heavy,
    orders.extreme,
    orders.hot,
    orders.recent,
    ...byStatusLists,
    ...byChannelLists,
  ])
}

export function extractCustomersVendorCandidateIds(catalog: z.infer<typeof customersUpstreamSchema>): string[] {
  const companyLists = catalog.companies ? Object.values(catalog.companies) : []
  const peopleLists = catalog.people ? Object.values(catalog.people) : []
  return collectValidUuids([...companyLists, ...peopleLists])
}

export function fallbackSkuForVariant(variantId: string, rawSku: string | null | undefined): string {
  if (typeof rawSku === 'string' && rawSku.trim().length > 0) {
    return rawSku.trim()
  }
  return `SKU-${variantId.slice(0, 8)}`
}

async function queryScopedVariants(
  db: PerfSeedDb,
  scope: SeedScope,
  candidateIds: readonly string[] | null,
): Promise<LinkedVariantRef[]> {
  type VariantRow = { id: string; product_id: string; sku: string | null }
  const rows: VariantRow[] = []

  if (candidateIds !== null) {
    if (candidateIds.length === 0) return []
    for (let offset = 0; offset < candidateIds.length; offset += IN_CLAUSE_CHUNK) {
      const chunk = candidateIds.slice(offset, offset + IN_CLAUSE_CHUNK)
      const result = await sql<VariantRow>`
        select v.id, v.product_id, v.sku
        from catalog_product_variants v
        join catalog_products p
          on p.id = v.product_id
         and p.tenant_id = v.tenant_id
         and p.organization_id = v.organization_id
         and p.is_active = true
         and p.deleted_at is null
        where v.tenant_id = ${scope.tenantId}
          and v.organization_id = ${scope.organizationId}
          and v.is_active = true
          and v.deleted_at is null
          and v.id in (${sql.join(chunk)})
        order by v.id asc
      `.execute(db)
      rows.push(...result.rows)
    }
    rows.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  } else {
    const result = await sql<VariantRow>`
      select v.id, v.product_id, v.sku
      from catalog_product_variants v
      join catalog_products p
        on p.id = v.product_id
       and p.tenant_id = v.tenant_id
       and p.organization_id = v.organization_id
       and p.is_active = true
       and p.deleted_at is null
      where v.tenant_id = ${scope.tenantId}
        and v.organization_id = ${scope.organizationId}
        and v.is_active = true
        and v.deleted_at is null
      order by v.id asc
    `.execute(db)
    rows.push(...result.rows)
  }

  return rows.map((row) => ({
    productId: row.product_id.toLowerCase(),
    variantId: row.id.toLowerCase(),
    sku: fallbackSkuForVariant(row.id.toLowerCase(), row.sku),
  }))
}

async function queryScopedOrders(
  db: PerfSeedDb,
  scope: SeedScope,
  candidateIds: readonly string[] | null,
): Promise<LinkedOrderRef[]> {
  type OrderRow = { id: string; status: string | null }
  const rows: OrderRow[] = []

  if (candidateIds !== null) {
    if (candidateIds.length === 0) return []
    for (let offset = 0; offset < candidateIds.length; offset += IN_CLAUSE_CHUNK) {
      const chunk = candidateIds.slice(offset, offset + IN_CLAUSE_CHUNK)
      const result = await sql<OrderRow>`
        select id, status
        from sales_orders
        where tenant_id = ${scope.tenantId}
          and organization_id = ${scope.organizationId}
          and deleted_at is null
          and id in (${sql.join(chunk)})
        order by id asc
      `.execute(db)
      rows.push(...result.rows)
    }
    rows.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  } else {
    const result = await sql<OrderRow>`
      select id, status
      from sales_orders
      where tenant_id = ${scope.tenantId}
        and organization_id = ${scope.organizationId}
        and deleted_at is null
      order by id asc
    `.execute(db)
    rows.push(...result.rows)
  }

  return rows.map((row) => ({
    orderId: row.id.toLowerCase(),
    status: row.status ?? null,
  }))
}

async function queryScopedVendors(
  db: PerfSeedDb,
  scope: SeedScope,
  candidateIds: readonly string[] | null,
): Promise<string[]> {
  type VendorRow = { id: string }
  const rows: VendorRow[] = []

  if (candidateIds !== null) {
    if (candidateIds.length === 0) return []
    for (let offset = 0; offset < candidateIds.length; offset += IN_CLAUSE_CHUNK) {
      const chunk = candidateIds.slice(offset, offset + IN_CLAUSE_CHUNK)
      const result = await sql<VendorRow>`
        select id
        from customer_entities
        where tenant_id = ${scope.tenantId}
          and organization_id = ${scope.organizationId}
          and deleted_at is null
          and id in (${sql.join(chunk)})
        order by id asc
      `.execute(db)
      rows.push(...result.rows)
    }
    rows.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  } else {
    const result = await sql<VendorRow>`
      select id
      from customer_entities
      where tenant_id = ${scope.tenantId}
        and organization_id = ${scope.organizationId}
        and deleted_at is null
      order by id asc
    `.execute(db)
    rows.push(...result.rows)
  }

  return rows.map((row) => row.id.toLowerCase())
}

export async function loadWmsLinkedPools(input: {
  db: PerfSeedDb
  scope: SeedScope
  catalogCatalogPath: string | null
  salesCatalogPath: string | null
  customersCatalogPath: string | null
  cwd?: string
}): Promise<{ ok: true; linkedPools: WmsLinkedPools } | { ok: false; message: string }> {
  let variantCandidates: string[] | null = null
  let orderCandidates: string[] | null = null
  let vendorCandidates: string[] | null = null

  try {
    if (input.catalogCatalogPath) {
      const loaded = await loadUpstreamCatalog(input.catalogCatalogPath, {
        cwd: input.cwd,
        schema: catalogUpstreamSchema,
        expectedScope: input.scope,
        expectedSuite: 'catalog',
      })
      variantCandidates = extractCatalogVariantCandidateIds(loaded.catalog)
    }
    if (input.salesCatalogPath) {
      const loaded = await loadUpstreamCatalog(input.salesCatalogPath, {
        cwd: input.cwd,
        schema: salesUpstreamSchema,
        expectedScope: input.scope,
        expectedSuite: 'sales',
      })
      orderCandidates = extractSalesOrderCandidateIds(loaded.catalog)
    }
    if (input.customersCatalogPath) {
      // No expectedSuite: existing customers catalog.json omits `suite`
      const loaded = await loadUpstreamCatalog(input.customersCatalogPath, {
        cwd: input.cwd,
        schema: customersUpstreamSchema,
        expectedScope: input.scope,
      })
      vendorCandidates = extractCustomersVendorCandidateIds(loaded.catalog)
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, message: `Invalid upstream catalog file: ${detail}` }
  }

  const variants = await queryScopedVariants(input.db, input.scope, variantCandidates)
  if (variants.length === 0) {
    return {
      ok: false,
      message: 'No active catalog_product_variants found in scope for --link-existing. Seed catalog first or verify --catalog-catalog.',
    }
  }

  const orders = await queryScopedOrders(input.db, input.scope, orderCandidates)
  if (orders.length === 0) {
    return {
      ok: false,
      message: 'No active sales_orders found in scope for --link-existing. Seed sales first or verify --sales-catalog.',
    }
  }

  const vendors = await queryScopedVendors(input.db, input.scope, vendorCandidates)

  const variantIds = variants.map((v) => v.variantId)
  const orderIds = orders.map((o) => o.orderId)

  const pools: LinkedReferencePool<unknown>[] = [
    {
      key: 'catalog_variants',
      source: 'database',
      table: 'catalog_product_variants',
      ids: variantIds,
      rows: variants,
      count: variants.length,
      fingerprint: computeReferenceFingerprint(variantIds),
    },
    {
      key: 'sales_orders',
      source: 'database',
      table: 'sales_orders',
      ids: orderIds,
      rows: orders,
      count: orders.length,
      fingerprint: computeReferenceFingerprint(orderIds),
    },
  ]

  if (vendors.length > 0) {
    pools.push({
      key: 'customer_entities',
      source: 'database',
      table: 'customer_entities',
      ids: vendors,
      rows: vendors.map((id) => ({ id })),
      count: vendors.length,
      fingerprint: computeReferenceFingerprint(vendors),
    })
  }

  const catalogInputs: WmsCatalogInputFlags = {
    catalog: Boolean(input.catalogCatalogPath),
    sales: Boolean(input.salesCatalogPath),
    customers: Boolean(input.customersCatalogPath),
  }

  return {
    ok: true,
    linkedPools: {
      variants,
      orders,
      vendors,
      pools,
      catalogInputs,
    },
  }
}

/**
 * On a fresh run with --allow-non-empty --link-existing, refuse before writing if any
 * selected linked catalog_product_id / catalog_variant_id already has a non-deleted
 * wms_product_inventory_profiles row or any selected sales_order_id already has a
 * non-deleted wms_sales_order_warehouse_assignments row in scope.
 */
export async function checkLinkedSecondaryCollisions(input: {
  db: PerfSeedDb
  scope: SeedScope
  productIds: readonly string[]
  variantIds: readonly string[]
  salesOrderIds: readonly string[]
}): Promise<GuardResult> {
  const uniqueProductIds = Array.from(new Set(input.productIds))
  for (let offset = 0; offset < uniqueProductIds.length; offset += IN_CLAUSE_CHUNK) {
    const chunk = uniqueProductIds.slice(offset, offset + IN_CLAUSE_CHUNK)
    const result = await sql<{ total: string | number }>`
      select count(*) as total
      from wms_product_inventory_profiles
      where tenant_id = ${input.scope.tenantId}
        and organization_id = ${input.scope.organizationId}
        and deleted_at is null
        and catalog_variant_id is null
        and catalog_product_id in (${sql.join(chunk)})
    `.execute(input.db)
    const count = Number(result.rows[0]?.total ?? 0)
    if (count > 0) {
      return {
        ok: false,
        message: `Found ${count} existing product-level wms_product_inventory_profiles row(s) colliding with selected linked products. Use a clean organization or a disjoint upstream catalog.`,
      }
    }
  }

  const uniqueVariantIds = Array.from(new Set(input.variantIds))
  for (let offset = 0; offset < uniqueVariantIds.length; offset += IN_CLAUSE_CHUNK) {
    const chunk = uniqueVariantIds.slice(offset, offset + IN_CLAUSE_CHUNK)
    const result = await sql<{ total: string | number }>`
      select count(*) as total
      from wms_product_inventory_profiles
      where tenant_id = ${input.scope.tenantId}
        and organization_id = ${input.scope.organizationId}
        and deleted_at is null
        and catalog_variant_id in (${sql.join(chunk)})
    `.execute(input.db)
    const count = Number(result.rows[0]?.total ?? 0)
    if (count > 0) {
      return {
        ok: false,
        message: `Found ${count} existing variant-level wms_product_inventory_profiles row(s) colliding with selected linked variants. Use a clean organization or a disjoint upstream catalog.`,
      }
    }
  }

  const uniqueOrderIds = Array.from(new Set(input.salesOrderIds))
  for (let offset = 0; offset < uniqueOrderIds.length; offset += IN_CLAUSE_CHUNK) {
    const chunk = uniqueOrderIds.slice(offset, offset + IN_CLAUSE_CHUNK)
    const result = await sql<{ total: string | number }>`
      select count(*) as total
      from wms_sales_order_warehouse_assignments
      where tenant_id = ${input.scope.tenantId}
        and organization_id = ${input.scope.organizationId}
        and deleted_at is null
        and sales_order_id in (${sql.join(chunk)})
    `.execute(input.db)
    const count = Number(result.rows[0]?.total ?? 0)
    if (count > 0) {
      return {
        ok: false,
        message: `Found ${count} existing wms_sales_order_warehouse_assignments row(s) colliding with selected linked sales orders. Use a clean organization or a disjoint upstream catalog.`,
      }
    }
  }

  return { ok: true }
}
