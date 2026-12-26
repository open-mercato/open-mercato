import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { ResponseEnricher, EnricherContext } from '@open-mercato/shared/lib/crud/response-enricher'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { E } from '#generated/entities.ids.generated'
import { ProductInventoryProfile } from './entities'
import {
  hasAnyWmsInventoryData,
  loadInventoryBalances,
  type WarehouseInventoryBalance,
} from '../lib/inventoryRead'
import { isBalanceLocationReservable, isBalanceLotEligible } from '../lib/inventoryPolicy'
import {
  WMS_ENRICHER_CACHE_TTL_MS,
  WMS_INVENTORY_CACHE_TAG,
} from '../lib/enricherCacheTags'

const logger = createLogger('wms').child({ component: 'catalog-enrichers' })

type CatalogProductRecord = Record<string, unknown> & { id?: string }
type CatalogVariantRecord = Record<string, unknown> & { id?: string; product_id?: string; productId?: string }

type CatalogVariantRow = {
  id?: string
  product_id?: string | null
  name?: string | null
  sku?: string | null
}

type ReorderState = 'no_profile' | 'healthy' | 'below_reorder_point' | 'below_safety_stock'

type InventoryProfileSummary = {
  profileId: string
  catalogProductId: string
  catalogVariantId: string | null
  defaultUom: string
  defaultStrategy: string
  trackLot: boolean
  trackSerial: boolean
  trackExpiration: boolean
  reorderPoint: string
  safetyStock: string
}

type StockSummaryItem = {
  catalogVariantId: string
  onHand: string
  reserved: string
  allocated: string
  available: string
}

type ReorderStatus = {
  state: ReorderState
  available: string
  reorderPoint: string
  safetyStock: string
}

type CatalogWmsEnrichment = {
  _wms: {
    inventoryProfile: InventoryProfileSummary | null
    stockSummary: StockSummaryItem[]
    reorderStatus: ReorderStatus
  }
}

type EnricherScope = EnricherContext & { em: EntityManager }
type Scope = { organizationId: string; tenantId: string }
type BalanceAggregate = { onHand: number; reserved: number; allocated: number; available: number }
type CacheLike = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) => Promise<unknown>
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
    return null
  }
  return null
}

function buildInventoryExistenceCacheKey(scope: Scope): string {
  return `wms:inventory:has-data:${scope.tenantId}:${scope.organizationId}`
}

async function hasCachedWmsInventoryData(
  context: EnricherScope,
  scope: Scope,
): Promise<boolean> {
  if (!scope.tenantId || !scope.organizationId) return true
  const cache = resolveCache(context)
  if (!cache) return true

  const cacheKey = buildInventoryExistenceCacheKey(scope)
  return runWithCacheTenant(scope.tenantId, async () => {
    try {
      const cached = await cache.get(cacheKey)
      if (typeof cached === 'boolean') return cached
    } catch (err) {
      logger.warn('Failed to read WMS inventory existence cache; failing open', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'wms',
        code: 'wms.inventory_existence_cache_failed',
        attributes: { operation: 'get' },
      })
      return true
    }

    const hasData = await hasAnyWmsInventoryData(context.em, scope)
    try {
      await cache.set(cacheKey, hasData, {
        ttl: WMS_ENRICHER_CACHE_TTL_MS,
        tags: [
          WMS_INVENTORY_CACHE_TAG,
          `tenant:${scope.tenantId}`,
          `organization:${scope.organizationId}`,
        ],
      })
    } catch (err) {
      logger.warn('Failed to write WMS inventory existence cache', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'wms',
        code: 'wms.inventory_existence_cache_failed',
        attributes: { operation: 'set' },
      })
    }
    return hasData
  })
}

const EMPTY_CATALOG_ENRICHMENT: CatalogWmsEnrichment = {
  _wms: {
    inventoryProfile: null,
    stockSummary: [],
    reorderStatus: {
      state: 'no_profile',
      available: '0',
      reorderPoint: '0',
      safetyStock: '0',
    },
  },
}

function extractRecordId(record: CatalogProductRecord): string | null {
  return typeof record.id === 'string' && record.id.trim().length > 0 ? record.id : null
}

function extractProductIdFromVariant(variant: CatalogVariantRow): string | null {
  return typeof variant.product_id === 'string' && variant.product_id.length > 0
    ? variant.product_id
    : null
}

function formatQuantity(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '0'
  const normalized = value.toFixed(4).replace(/\.?0+$/, '')
  return normalized.length > 0 ? normalized : '0'
}

function toInventoryProfileSummary(profile: ProductInventoryProfile): InventoryProfileSummary {
  return {
    profileId: profile.id,
    catalogProductId: profile.catalogProductId,
    catalogVariantId: profile.catalogVariantId ?? null,
    defaultUom: profile.defaultUom,
    defaultStrategy: profile.defaultStrategy,
    trackLot: profile.trackLot,
    trackSerial: profile.trackSerial,
    trackExpiration: profile.trackExpiration,
    reorderPoint: profile.reorderPoint,
    safetyStock: profile.safetyStock,
  }
}

function resolveReorderStatus(
  availableQuantity: number,
  profile: ProductInventoryProfile | null | undefined,
): ReorderStatus {
  if (!profile) {
    return {
      state: 'no_profile',
      available: formatQuantity(availableQuantity),
      reorderPoint: '0',
      safetyStock: '0',
    }
  }

  const reorderPoint = Number(profile.reorderPoint)
  const safetyStock = Number(profile.safetyStock)
  let state: ReorderState = 'healthy'

  if (availableQuantity <= safetyStock) {
    state = 'below_safety_stock'
  } else if (availableQuantity <= reorderPoint) {
    state = 'below_reorder_point'
  }

  return {
    state,
    available: formatQuantity(availableQuantity),
    reorderPoint: profile.reorderPoint,
    safetyStock: profile.safetyStock,
  }
}

function buildBalanceSummaryByVariant(
  balances: WarehouseInventoryBalance[],
): Map<string, BalanceAggregate> {
  const byVariant = new Map<string, BalanceAggregate>()

  for (const balance of balances) {
    // Match reservation / sales-automation: staging/dock are inbound holding
    // and must not inflate widget "Available" (or sellable on-hand aggregates).
    if (!isBalanceLocationReservable(balance)) continue

    const current = byVariant.get(balance.catalogVariantId) ?? {
      onHand: 0,
      reserved: 0,
      allocated: 0,
      available: 0,
    }

    current.onHand += Number(balance.quantityOnHand)
    current.reserved += Number(balance.quantityReserved)
    current.allocated += Number(balance.quantityAllocated)
    // Quarantined, held and expired lots are still on hand but cannot be reserved.
    if (isBalanceLotEligible(balance)) {
      current.available +=
        Number(balance.quantityOnHand) - Number(balance.quantityReserved) - Number(balance.quantityAllocated)
    }

    byVariant.set(balance.catalogVariantId, current)
  }

  return byVariant
}

function buildStockSummaryItem(
  catalogVariantId: string,
  aggregate: BalanceAggregate | undefined,
): StockSummaryItem {
  return {
    catalogVariantId,
    onHand: formatQuantity(aggregate?.onHand ?? 0),
    reserved: formatQuantity(aggregate?.reserved ?? 0),
    allocated: formatQuantity(aggregate?.allocated ?? 0),
    available: formatQuantity(aggregate?.available ?? 0),
  }
}

async function loadCatalogVariants(
  context: EnricherContext,
  productIds: string[],
  scope: Scope,
): Promise<CatalogVariantRow[]> {
  if (productIds.length === 0) return []
  const container = context.container as { resolve: (name: string) => unknown }
  const queryEngine = container.resolve('queryEngine') as QueryEngine
  const result = await queryEngine.query<CatalogVariantRow>(E.catalog.catalog_product_variant, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    filters: { product_id: { $in: productIds } },
    fields: ['id', 'product_id'],
    sort: [{ field: 'created_at', dir: 'asc' as never }],
    page: { page: 1, pageSize: 5000 },
  })
  return result.items
}

async function loadProductInventoryProfiles(
  em: EntityManager,
  productIds: string[],
  scope: Scope,
): Promise<ProductInventoryProfile[]> {
  if (productIds.length === 0) return []
  return findWithDecryption(
    em,
    ProductInventoryProfile,
    {
      catalogProductId: { $in: productIds },
      catalogVariantId: null,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    undefined,
    scope,
  )
}

async function loadVariantInventoryProfiles(
  em: EntityManager,
  variantIds: string[],
  scope: Scope,
): Promise<ProductInventoryProfile[]> {
  if (variantIds.length === 0) return []
  return findWithDecryption(
    em,
    ProductInventoryProfile,
    {
      catalogVariantId: { $in: variantIds },
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    undefined,
    scope,
  )
}

const catalogProductInventoryEnricher: ResponseEnricher<CatalogProductRecord, CatalogWmsEnrichment> = {
  id: 'wms.catalog-product-inventory',
  targetEntity: E.catalog.catalog_product,
  features: ['wms.view'],
  priority: 40,
  timeout: 2000,
  fallback: EMPTY_CATALOG_ENRICHMENT,
  // Reads inventory profiles and balances; also reads catalog variants, so the
  // catalog variant events invalidate the inventory tag too.
  cache: {
    strategy: 'read-through',
    ttl: WMS_ENRICHER_CACHE_TTL_MS,
    tags: [WMS_INVENTORY_CACHE_TAG],
  },

  async enrichOne(record, context: EnricherScope) {
    return (await this.enrichMany!([record], context))[0]
  },

  async enrichMany(records, context: EnricherScope) {
    if (records.length === 0) return records as Array<CatalogProductRecord & CatalogWmsEnrichment>

    const productIds = records
      .map(extractRecordId)
      .filter((value): value is string => Boolean(value))

    if (productIds.length === 0) {
      return records.map((record) => ({ ...record, ...EMPTY_CATALOG_ENRICHMENT }))
    }

    const scope = { organizationId: context.organizationId, tenantId: context.tenantId }
    if (!(await hasCachedWmsInventoryData(context, scope))) {
      return records.map((record) => ({ ...record, ...EMPTY_CATALOG_ENRICHMENT }))
    }

    const em = context.em.fork()

    const variants = await loadCatalogVariants(context, productIds, scope)
    const variantIds = variants
      .map((variant) => variant.id)
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
    const [productProfiles, balances] = await Promise.all([
      loadProductInventoryProfiles(em, productIds, scope),
      loadInventoryBalances(em, variantIds, scope),
    ])

    const profileByProductId = new Map(
      productProfiles.map((profile) => [profile.catalogProductId, profile] as const),
    )
    const balanceByVariantId = buildBalanceSummaryByVariant(balances)
    const variantIdsByProductId = new Map<string, string[]>()

    for (const variant of variants) {
      const productId = extractProductIdFromVariant(variant)
      if (!productId || typeof variant.id !== 'string') continue
      const entries = variantIdsByProductId.get(productId) ?? []
      entries.push(variant.id)
      variantIdsByProductId.set(productId, entries)
    }

    return records.map((record) => {
      const productId = extractRecordId(record)
      if (!productId) {
        return { ...record, ...EMPTY_CATALOG_ENRICHMENT }
      }

      const profile = profileByProductId.get(productId) ?? null
      const stockSummary = (variantIdsByProductId.get(productId) ?? []).map((variantId) =>
        buildStockSummaryItem(variantId, balanceByVariantId.get(variantId)),
      )
      const totalAvailable = stockSummary.reduce(
        (sum, item) => sum + Number(item.available),
        0,
      )

      return {
        ...record,
        _wms: {
          inventoryProfile: profile ? toInventoryProfileSummary(profile) : null,
          stockSummary,
          reorderStatus: resolveReorderStatus(totalAvailable, profile),
        },
      }
    })
  },
}

const catalogVariantInventoryEnricher: ResponseEnricher<CatalogVariantRecord, CatalogWmsEnrichment> = {
  id: 'wms.catalog-variant-inventory',
  targetEntity: E.catalog.catalog_product_variant,
  features: ['wms.view'],
  priority: 40,
  timeout: 2000,
  fallback: EMPTY_CATALOG_ENRICHMENT,
  // Reads inventory profiles and balances for the variant only.
  cache: {
    strategy: 'read-through',
    ttl: WMS_ENRICHER_CACHE_TTL_MS,
    tags: [WMS_INVENTORY_CACHE_TAG],
  },

  async enrichOne(record, context: EnricherScope) {
    return (await this.enrichMany!([record], context))[0]
  },

  async enrichMany(records, context: EnricherScope) {
    if (records.length === 0) return records as Array<CatalogVariantRecord & CatalogWmsEnrichment>

    const variantIds = records
      .map(extractRecordId)
      .filter((value): value is string => Boolean(value))

    if (variantIds.length === 0) {
      return records.map((record) => ({ ...record, ...EMPTY_CATALOG_ENRICHMENT }))
    }

    const scope = { organizationId: context.organizationId, tenantId: context.tenantId }
    if (!(await hasCachedWmsInventoryData(context, scope))) {
      return records.map((record) => ({ ...record, ...EMPTY_CATALOG_ENRICHMENT }))
    }

    const em = context.em.fork()

    const [profiles, balances] = await Promise.all([
      loadVariantInventoryProfiles(em, variantIds, scope),
      loadInventoryBalances(em, variantIds, scope),
    ])

    const profileByVariantId = new Map(
      profiles
        .filter((profile): profile is ProductInventoryProfile & { catalogVariantId: string } => typeof profile.catalogVariantId === 'string')
        .map((profile) => [profile.catalogVariantId, profile] as const),
    )
    const balanceByVariantId = buildBalanceSummaryByVariant(balances)

    return records.map((record) => {
      const variantId = extractRecordId(record)
      if (!variantId) {
        return { ...record, ...EMPTY_CATALOG_ENRICHMENT }
      }

      const profile = profileByVariantId.get(variantId) ?? null
      const stockSummary = [buildStockSummaryItem(variantId, balanceByVariantId.get(variantId))]

      return {
        ...record,
        _wms: {
          inventoryProfile: profile ? toInventoryProfileSummary(profile) : null,
          stockSummary,
          reorderStatus: resolveReorderStatus(Number(stockSummary[0]?.available ?? 0), profile),
        },
      }
    })
  },
}

export const enrichers: ResponseEnricher[] = [
  catalogProductInventoryEnricher,
  catalogVariantInventoryEnricher,
]
