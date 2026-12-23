/**
 * Catalog Image Enricher
 *
 * Overrides the snapshot's `thumbnailUrl` with a freshly built URL from the
 * product/variant's current `defaultMediaId`. This ensures quote/order lines
 * always reflect the latest product image, even when the underlying attachment
 * changes. The snapshot serves as fallback for deleted products.
 *
 * Uses raw Kysely queries because cross-module ORM entity class references
 * do not resolve correctly at runtime (the imported class does not match the
 * entity registered in MikroORM's metadata by the app bootstrap).
 */

import type { Kysely } from 'kysely'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { ResponseEnricher, EnricherContext } from '@open-mercato/shared/lib/crud/response-enricher'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildAttachmentImageUrl } from '../../attachments/lib/imageUrls'

const logger = createLogger('sales').child({ component: 'catalog-image-enricher' })
const CATALOG_IMAGE_EXISTENCE_CACHE_TTL_MS = 30_000

type LineRecord = Record<string, unknown> & { id: string }

type SnapshotNode = { thumbnailUrl?: string | null; [key: string]: unknown }
type CatalogSnapshot = { product?: SnapshotNode; variant?: SnapshotNode; [key: string]: unknown }
type Scope = { organizationId: string; tenantId: string }
type CacheLike = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) => Promise<unknown>
}

type CatalogMediaTableRow = {
  id: string
  default_media_id: string | null
  organization_id: string
  tenant_id: string
  deleted_at: Date | null
}

type CatalogMediaDb = {
  catalog_products: CatalogMediaTableRow
  catalog_product_variants: CatalogMediaTableRow
}

type CatalogMediaTable = keyof CatalogMediaDb

function getDb(em: unknown): Kysely<CatalogMediaDb> | null {
  const getter = (em as { getKysely?: () => Kysely<CatalogMediaDb> } | null | undefined)?.getKysely
  return typeof getter === 'function' ? getter.call(em) : null
}

function resolveCache(context: EnricherContext): CacheLike | null {
  const container = context.container as { resolve?: (name: string) => unknown } | undefined
  if (!container?.resolve) return null
  try {
    const candidate = container.resolve('cache') as CacheLike
    if (candidate && typeof candidate.get === 'function' && typeof candidate.set === 'function') {
      return candidate
    }
  } catch {
    // Cache service is optional; fail open when unregistered.
    return null
  }
  return null
}

function buildCatalogMediaExistenceCacheKey(table: CatalogMediaTable, scope: Scope): string {
  return `sales:catalog-image:has-data:${table}:${scope.tenantId}:${scope.organizationId}`
}

async function hasAnyCatalogMediaTableData(
  db: Kysely<CatalogMediaDb>,
  table: CatalogMediaTable,
  scope: Scope,
): Promise<boolean> {
  if (!scope.organizationId || !scope.tenantId) return true
  const rows = await db
    .selectFrom(table)
    .select('id')
    .where('organization_id', '=', scope.organizationId)
    .where('tenant_id', '=', scope.tenantId)
    .where('deleted_at', 'is', null)
    .limit(1)
    .execute()
  return rows.length > 0
}

async function hasCachedCatalogMediaTableData(
  context: EnricherContext,
  db: Kysely<CatalogMediaDb>,
  table: CatalogMediaTable,
  scope: Scope,
): Promise<boolean> {
  if (!scope.tenantId || !scope.organizationId) return true
  const cache = resolveCache(context)
  if (!cache) return true

  const cacheKey = buildCatalogMediaExistenceCacheKey(table, scope)
  return runWithCacheTenant(scope.tenantId, async () => {
    try {
      const cached = await cache.get(cacheKey)
      if (typeof cached === 'boolean') return cached
    } catch (err) {
      logger.warn('Failed to read catalog media existence cache; failing open', {
        table,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'sales',
        code: 'sales.catalog_image_existence_cache_failed',
        attributes: { operation: 'get', table },
      })
      return true
    }

    let hasData: boolean
    try {
      hasData = await hasAnyCatalogMediaTableData(db, table, scope)
    } catch (err) {
      logger.warn('Failed to query catalog media existence; failing open', {
        table,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'sales',
        code: 'sales.catalog_image_existence_query_failed',
        attributes: { table },
      })
      return true
    }

    try {
      await cache.set(cacheKey, hasData, {
        ttl: CATALOG_IMAGE_EXISTENCE_CACHE_TTL_MS,
        tags: [
          `tenant:${scope.tenantId}`,
          `organization:${scope.organizationId}`,
        ],
      })
    } catch (err) {
      logger.warn('Failed to write catalog media existence cache', {
        table,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'sales',
        code: 'sales.catalog_image_existence_cache_failed',
        attributes: { operation: 'set', table },
      })
    }
    return hasData
  })
}

async function fetchMediaIds(
  db: Kysely<CatalogMediaDb>,
  table: CatalogMediaTable,
  ids: Set<string>,
  organizationId: string,
): Promise<Map<string, string | null>> {
  const map = new Map<string, string | null>()
  if (ids.size === 0) return map

  const rows = await db
    .selectFrom(table)
    .select(['id', 'default_media_id'])
    .where('id', 'in', [...ids])
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .execute()

  for (const row of rows) {
    map.set(row.id, row.default_media_id ? buildAttachmentImageUrl(row.default_media_id) : null)
  }
  return map
}

function enrichRecords(
  records: LineRecord[],
  productMedia: Map<string, string | null>,
  variantMedia: Map<string, string | null>,
): LineRecord[] {
  return records.map((record) => {
    const productId = record['product_id'] as string | undefined
    const variantId = record['product_variant_id'] as string | undefined

    const productUrl = productId ? productMedia.get(productId) : undefined
    const variantUrl = variantId ? variantMedia.get(variantId) : undefined
    if (productUrl === undefined && variantUrl === undefined) return record

    const snapshot = (record['catalog_snapshot'] as CatalogSnapshot | null | undefined) ?? {}
    const updatedSnapshot = { ...snapshot }

    if (productUrl !== undefined) {
      updatedSnapshot.product = { ...snapshot.product, thumbnailUrl: productUrl ?? snapshot.product?.thumbnailUrl }
    }
    if (variantUrl !== undefined) {
      updatedSnapshot.variant = { ...snapshot.variant, thumbnailUrl: variantUrl ?? snapshot.variant?.thumbnailUrl }
    }

    const changed =
      updatedSnapshot.product?.thumbnailUrl !== snapshot.product?.thumbnailUrl ||
      updatedSnapshot.variant?.thumbnailUrl !== snapshot.variant?.thumbnailUrl
    if (!changed) return record

    return { ...record, catalog_snapshot: updatedSnapshot }
  })
}

function createCatalogImageEnricher(targetEntity: string): ResponseEnricher<LineRecord> {
  return {
    id: `sales.catalog-image:${targetEntity}`,
    targetEntity,
    features: [],
    priority: 5,
    timeout: 1000,
    critical: false,
    fallback: {},

    async enrichOne(record, context: EnricherContext) {
      return (await this.enrichMany!([record], context))[0]
    },

    async enrichMany(records, context: EnricherContext) {
      if (records.length === 0) return records

      const db = getDb(context.em)
      if (!db) return records

      const productIds = new Set<string>()
      const variantIds = new Set<string>()
      for (const record of records) {
        if (typeof record['product_id'] === 'string') productIds.add(record['product_id'])
        if (typeof record['product_variant_id'] === 'string') variantIds.add(record['product_variant_id'])
      }
      if (productIds.size === 0 && variantIds.size === 0) return records

      const scope = { organizationId: context.organizationId, tenantId: context.tenantId }
      const [hasProducts, hasVariants] = await Promise.all([
        productIds.size > 0
          ? hasCachedCatalogMediaTableData(context, db, 'catalog_products', scope)
          : Promise.resolve(false),
        variantIds.size > 0
          ? hasCachedCatalogMediaTableData(context, db, 'catalog_product_variants', scope)
          : Promise.resolve(false),
      ])
      if (!hasProducts && !hasVariants) return records

      const [productMedia, variantMedia] = await Promise.all([
        hasProducts
          ? fetchMediaIds(db, 'catalog_products', productIds, context.organizationId)
          : Promise.resolve(new Map<string, string | null>()),
        hasVariants
          ? fetchMediaIds(db, 'catalog_product_variants', variantIds, context.organizationId)
          : Promise.resolve(new Map<string, string | null>()),
      ])

      return enrichRecords(records, productMedia, variantMedia)
    },
  }
}

export const enrichers: ResponseEnricher[] = [
  createCatalogImageEnricher('sales:sales_quote_line'),
  createCatalogImageEnricher('sales:sales_order_line'),
]
