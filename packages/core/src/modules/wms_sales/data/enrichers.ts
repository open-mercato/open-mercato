import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { ResponseEnricher, EnricherContext } from '@open-mercato/shared/lib/crud/response-enricher'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { E } from '#generated/entities.ids.generated'
import { formatCatalogVariantLabel } from '@open-mercato/core/modules/wms/lib/inventoryDisplayUi'
import { isBalanceLocationReservable } from '@open-mercato/core/modules/wms/lib/inventoryPolicy'
import { resolvePrimaryWarehouseId } from '@open-mercato/core/modules/wms/lib/primaryWarehousePolicy'
import { loadExplicitAssignments } from '@open-mercato/core/modules/wms/lib/salesOrderWarehouseAssignment'
import {
  hasAnyWmsSalesOrderData,
  loadInboundSummary,
  loadInventoryBalances,
  loadInventoryReservations,
  loadWarehousesByIds,
  type InboundSummary,
  type WarehouseInventoryReservation,
} from '@open-mercato/core/modules/wms/lib/inventoryRead'
import {
  WMS_ENRICHER_CACHE_TTL_MS,
  WMS_INVENTORY_CACHE_TAG,
  WMS_WAREHOUSE_CACHE_TAG,
} from '@open-mercato/core/modules/wms/lib/enricherCacheTags'
import { readWmsIntegrationToggle } from '@open-mercato/core/modules/wms/lib/wmsIntegrationToggles'

const logger = createLogger('wms_sales').child({ component: 'sales-order-enricher' })

type EnricherScope = EnricherContext & { em: EntityManager }
type Scope = { organizationId: string; tenantId: string }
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
    // Cache service is optional; fail open when unregistered.
    return null
  }
  return null
}

function buildSalesOrderExistenceCacheKey(scope: Scope): string {
  return `wms:sales-order:has-data:${scope.tenantId}:${scope.organizationId}`
}

async function hasCachedWmsSalesOrderData(
  context: EnricherScope,
  scope: Scope,
): Promise<boolean> {
  if (!scope.tenantId || !scope.organizationId) return true
  const cache = resolveCache(context)
  if (!cache) return true

  const cacheKey = buildSalesOrderExistenceCacheKey(scope)
  return runWithCacheTenant(scope.tenantId, async () => {
    try {
      const cached = await cache.get(cacheKey)
      if (typeof cached === 'boolean') return cached
    } catch (err) {
      logger.warn('Failed to read WMS sales-order existence cache; failing open', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'wms_sales',
        code: 'wms_sales.sales_order_existence_cache_failed',
        attributes: { operation: 'get' },
      })
      return true
    }

    let hasData: boolean
    try {
      hasData = await hasAnyWmsSalesOrderData(context.em, scope)
    } catch (err) {
      logger.warn('Failed to query WMS sales-order existence; failing open', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'wms_sales',
        code: 'wms_sales.sales_order_existence_query_failed',
      })
      return true
    }

    try {
      await cache.set(cacheKey, hasData, {
        ttl: WMS_ENRICHER_CACHE_TTL_MS,
        tags: [
          WMS_INVENTORY_CACHE_TAG,
          WMS_WAREHOUSE_CACHE_TAG,
          `tenant:${scope.tenantId}`,
          `organization:${scope.organizationId}`,
        ],
      })
    } catch (err) {
      logger.warn('Failed to write WMS sales-order existence cache', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'wms_sales',
        code: 'wms_sales.sales_order_existence_cache_failed',
        attributes: { operation: 'set' },
      })
    }
    return hasData
  })
}

type SalesOrderRecord = Record<string, unknown> & { id?: string }

type SalesOrderLineRow = {
  id?: string
  order_id?: string | null
  product_variant_id?: string | null
  quantity?: string | number | null
  line_number?: number | null
  status?: string | null
}

type CatalogVariantRow = {
  id?: string
  product_id?: string | null
  name?: string | null
  sku?: string | null
}

type ReservationSummaryItem = {
  id: string
  reservationLabel: string
  catalogVariantId: string
  warehouseId: string | null
  warehouseName: string | null
  quantity: string
  variantName: string | null
  variantSku: string | null
}

type ReservationStatus = 'unreserved' | 'partially_reserved' | 'fully_reserved'

type SalesOrderWmsEnrichment = {
  _wms: {
    assignedWarehouseId: string | null
    assignedWarehouseName: string | null
    isExplicitlyAssigned: boolean
    stockSummary: Array<{
      catalogVariantId: string
      available: string
      reserved: string
    }>
    reservationSummary: {
      status: ReservationStatus
      reservationIds: string[]
      reservations: ReservationSummaryItem[]
    }
    inboundSummary: InboundSummary
  }
}

const EMPTY_INBOUND_SUMMARY: InboundSummary = {
  openAsnCount: 0,
  nextExpectedAt: null,
}

const EMPTY_ENRICHMENT: SalesOrderWmsEnrichment = {
  _wms: {
    assignedWarehouseId: null,
    assignedWarehouseName: null,
    isExplicitlyAssigned: false,
    stockSummary: [],
    reservationSummary: {
      status: 'unreserved',
      reservationIds: [],
      reservations: [],
    },
    inboundSummary: EMPTY_INBOUND_SUMMARY,
  },
}

function extractRecordId(record: SalesOrderRecord): string | null {
  return typeof record.id === 'string' && record.id.trim().length > 0 ? record.id : null
}

function extractOrderIdFromLine(line: SalesOrderLineRow): string | null {
  return typeof line.order_id === 'string' && line.order_id.length > 0 ? line.order_id : null
}

function extractWarehouseId(reservation: WarehouseInventoryReservation): string | null {
  const relation = reservation.warehouse as { id?: string } | undefined
  return typeof relation?.id === 'string' ? relation.id : null
}

function addToMap(map: Map<string, number>, key: string, value: string | number | null | undefined) {
  const numeric = typeof value === 'number' ? value : Number(value ?? 0)
  map.set(key, (map.get(key) ?? 0) + numeric)
}

function formatQuantity(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '0'
  const normalized = value.toFixed(4).replace(/\.?0+$/, '')
  return normalized.length > 0 ? normalized : '0'
}

function resolveReservationStatus(requiredQuantity: number, reservedQuantity: number): ReservationStatus {
  if (requiredQuantity <= 0 || reservedQuantity <= 0) return 'unreserved'
  if (reservedQuantity + 0.0001 < requiredQuantity) return 'partially_reserved'
  return 'fully_reserved'
}

function buildReservationLabel(input: {
  id: string
  variantName: string | null
  variantSku: string | null
  warehouseName: string | null
  quantity: string
}): string {
  const variantLabel = formatCatalogVariantLabel({
    variant_name: input.variantName,
    variant_sku: input.variantSku,
  })
  const segments: string[] = []
  if (variantLabel && variantLabel !== '—') segments.push(variantLabel)
  const warehouseName = input.warehouseName?.trim()
  if (warehouseName) segments.push(warehouseName)
  const quantity = formatQuantity(Number(input.quantity))
  if (quantity !== '0') segments.push(quantity)
  return segments.length > 0 ? segments.join(' · ') : input.id
}

function toReservationSummaryItem(
  reservation: WarehouseInventoryReservation,
  warehouseNamesById: Map<string, string>,
  variantLabelsById: Map<string, { name: string | null; sku: string | null }>,
): ReservationSummaryItem {
  const warehouseId = extractWarehouseId(reservation)
  const warehouseName = warehouseId ? (warehouseNamesById.get(warehouseId) ?? null) : null
  const variantMeta = variantLabelsById.get(reservation.catalogVariantId)
  const variantName = variantMeta?.name ?? null
  const variantSku = variantMeta?.sku ?? null
  const quantity = formatQuantity(Number(reservation.quantity))
  return {
    id: reservation.id,
    reservationLabel: buildReservationLabel({
      id: reservation.id,
      variantName,
      variantSku,
      warehouseName,
      quantity,
    }),
    catalogVariantId: reservation.catalogVariantId,
    warehouseId,
    warehouseName,
    quantity,
    variantName,
    variantSku,
  }
}

async function isSalesOrderInventoryEnabled(context: EnricherContext): Promise<boolean> {
  return readWmsIntegrationToggle(
    context.container as { resolve?: (name: string) => unknown } | undefined,
    'wms_integration_sales_order_inventory',
    context.tenantId,
  )
}

async function loadOrderLines(
  context: EnricherContext,
  orderIds: string[],
  scope: Scope,
): Promise<SalesOrderLineRow[]> {
  if (orderIds.length === 0) return []
  // Read sales order lines via QueryEngine instead of importing the sales ORM
  // entity. Keeps the WMS module decoupled from sales internals; queryEngine
  // resolves the base table via Mikro-ORM metadata.
  const container = context.container as { resolve: (name: string) => unknown }
  const queryEngine = container.resolve('queryEngine') as QueryEngine
  const result = await queryEngine.query<SalesOrderLineRow>(E.sales.sales_order_line, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    filters: { order_id: { $in: orderIds } },
    fields: ['id', 'order_id', 'product_variant_id', 'quantity', 'line_number', 'status'],
    sort: [{ field: 'line_number', dir: 'asc' as never }],
    page: { page: 1, pageSize: 5000 },
  })
  return result.items
}

async function loadCatalogVariantLabelsByIds(
  context: EnricherContext,
  variantIds: string[],
  scope: Scope,
): Promise<Map<string, { name: string | null; sku: string | null }>> {
  if (variantIds.length === 0) return new Map()
  const container = context.container as { resolve: (name: string) => unknown }
  const queryEngine = container.resolve('queryEngine') as QueryEngine
  const result = await queryEngine.query<CatalogVariantRow>(E.catalog.catalog_product_variant, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    filters: { id: { $in: variantIds } },
    fields: ['id', 'name', 'sku'],
    page: { page: 1, pageSize: Math.max(variantIds.length, 1) },
  })
  const labels = new Map<string, { name: string | null; sku: string | null }>()
  for (const row of result.items) {
    if (typeof row.id !== 'string' || row.id.length === 0) continue
    labels.set(row.id, {
      name: typeof row.name === 'string' ? row.name : null,
      sku: typeof row.sku === 'string' ? row.sku : null,
    })
  }
  return labels
}

const salesOrderInventoryEnricher: ResponseEnricher<SalesOrderRecord, SalesOrderWmsEnrichment> = {
  id: 'wms.sales-order-inventory',
  targetEntity: E.sales.sales_order,
  features: ['wms.view'],
  priority: 40,
  timeout: 2000,
  fallback: EMPTY_ENRICHMENT,
  // Reads reservations, balances, the primary warehouse and the explicit
  // assignment, so it depends on both the inventory and the warehouse tags.
  cache: {
    strategy: 'read-through',
    ttl: WMS_ENRICHER_CACHE_TTL_MS,
    tags: [WMS_INVENTORY_CACHE_TAG, WMS_WAREHOUSE_CACHE_TAG],
  },

  async enrichOne(record, context: EnricherScope) {
    return (await this.enrichMany!([record], context))[0]
  },

  async enrichMany(records, context: EnricherScope) {
    if (records.length === 0) return records as Array<SalesOrderRecord & SalesOrderWmsEnrichment>
    const enabled = await isSalesOrderInventoryEnabled(context)
    if (!enabled) return records as Array<SalesOrderRecord & SalesOrderWmsEnrichment>

    const orderIds = records
      .map(extractRecordId)
      .filter((value): value is string => Boolean(value))

    if (orderIds.length === 0) {
      return records.map((record) => ({ ...record, ...EMPTY_ENRICHMENT }))
    }

    const scope = { organizationId: context.organizationId, tenantId: context.tenantId }
    if (!(await hasCachedWmsSalesOrderData(context, scope))) {
      return records.map((record) => ({ ...record, ...EMPTY_ENRICHMENT }))
    }

    // Isolate concurrent WMS inventory reads from the caller's request EM identity map.
    const em = context.em.fork()

    const lines = await loadOrderLines(context, orderIds, scope)

    const variantIds = Array.from(
      new Set(
        lines
          .map((line) => line.product_variant_id)
          .filter((value): value is string => typeof value === 'string' && value.length > 0),
      ),
    )

    // inboundSummary is best-effort (raw ASN SQL); isolate so a missing table /
    // migration lag cannot reject the whole Promise.all and drop stock/reservation.
    const [reservations, balances, primaryWarehouseId, explicitAssignments, inboundSummary] =
      await Promise.all([
        loadInventoryReservations(em, 'order', orderIds, scope),
        loadInventoryBalances(em, variantIds, scope),
        resolvePrimaryWarehouseId(em, scope),
        loadExplicitAssignments(em, orderIds, scope),
        loadInboundSummary(em, scope).catch(() => EMPTY_INBOUND_SUMMARY),
      ])

    const explicitWarehouseIdsByOrder = new Map<string, string>()
    for (const assignment of explicitAssignments) {
      const warehouseRel = assignment.warehouse as { id?: string } | undefined
      const warehouseId = warehouseRel?.id
      if (warehouseId) {
        explicitWarehouseIdsByOrder.set(assignment.salesOrderId, warehouseId)
      }
    }

    const reservationWarehouseIds = reservations
      .map(extractWarehouseId)
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
    const allRelevantWarehouseIds = Array.from(
      new Set([
        ...Array.from(explicitWarehouseIdsByOrder.values()),
        ...reservationWarehouseIds,
        ...(primaryWarehouseId ? [primaryWarehouseId] : []),
      ]),
    )
    const warehouses = await loadWarehousesByIds(em, allRelevantWarehouseIds, scope)
    const warehouseNamesById = new Map(warehouses.map((w) => [w.id, w.name]))

    const activeReservationVariantIds = Array.from(
      new Set(
        reservations
          .filter((reservation) => reservation.status === 'active')
          .map((reservation) => reservation.catalogVariantId)
          .filter((value): value is string => typeof value === 'string' && value.length > 0),
      ),
    )
    const variantLabelsById = await loadCatalogVariantLabelsByIds(
      context,
      activeReservationVariantIds,
      scope,
    )

    const variantAvailability = new Map<string, number>()
    const variantReserved = new Map<string, number>()
    for (const balance of balances) {
      // Staging/dock must not count toward Available (same rule as reserve path).
      if (isBalanceLocationReservable(balance)) {
        addToMap(
          variantAvailability,
          balance.catalogVariantId,
          Number(balance.quantityOnHand) - Number(balance.quantityReserved) - Number(balance.quantityAllocated),
        )
      }
      addToMap(variantReserved, balance.catalogVariantId, balance.quantityReserved)
    }

    const variantOrderBySalesOrder = new Map<string, string[]>()
    const requiredBySalesOrder = new Map<string, number>()

    for (const line of lines) {
      const orderId = extractOrderIdFromLine(line)
      const variantId = line.product_variant_id ?? null
      if (!orderId || !variantId) continue

      const variantOrder = variantOrderBySalesOrder.get(orderId) ?? []
      if (!variantOrder.includes(variantId)) {
        variantOrder.push(variantId)
        variantOrderBySalesOrder.set(orderId, variantOrder)
      }
      requiredBySalesOrder.set(orderId, (requiredBySalesOrder.get(orderId) ?? 0) + Number(line.quantity))
    }

    const activeReservationsBySalesOrder = new Map<string, WarehouseInventoryReservation[]>()
    const reservedBySalesOrder = new Map<string, number>()

    for (const reservation of reservations) {
      if (reservation.status !== 'active') continue
      const orderId = reservation.sourceId
      const activeReservations = activeReservationsBySalesOrder.get(orderId) ?? []
      activeReservations.push(reservation)
      activeReservationsBySalesOrder.set(orderId, activeReservations)
      reservedBySalesOrder.set(orderId, (reservedBySalesOrder.get(orderId) ?? 0) + Number(reservation.quantity))
    }

    return records.map((record) => {
      const orderId = extractRecordId(record)
      if (!orderId) {
        return { ...record, ...EMPTY_ENRICHMENT }
      }

      const reservationsForOrder = activeReservationsBySalesOrder.get(orderId) ?? []
      const warehouseIds = Array.from(
        new Set(
          reservationsForOrder
            .map(extractWarehouseId)
            .filter((value): value is string => typeof value === 'string' && value.length > 0),
        ),
      )
      const variantIdsForOrder = variantOrderBySalesOrder.get(orderId) ?? []

      const explicitWarehouseId = explicitWarehouseIdsByOrder.get(orderId) ?? null
      const isExplicitlyAssigned = explicitWarehouseId !== null

      let assignedWarehouseId: string | null
      if (isExplicitlyAssigned) {
        assignedWarehouseId = explicitWarehouseId
      } else if (warehouseIds.length === 1) {
        assignedWarehouseId = warehouseIds[0]
      } else if (warehouseIds.length === 0 && primaryWarehouseId) {
        assignedWarehouseId = primaryWarehouseId
      } else {
        assignedWarehouseId = null
      }

      const assignedWarehouseName = assignedWarehouseId
        ? (warehouseNamesById.get(assignedWarehouseId) ?? null)
        : null

      const reservationItems = reservationsForOrder.map((reservation) =>
        toReservationSummaryItem(reservation, warehouseNamesById, variantLabelsById),
      )

      return {
        ...record,
        _wms: {
          assignedWarehouseId,
          assignedWarehouseName,
          isExplicitlyAssigned,
          stockSummary: variantIdsForOrder.map((catalogVariantId) => ({
            catalogVariantId,
            available: formatQuantity(variantAvailability.get(catalogVariantId) ?? 0),
            reserved: formatQuantity(variantReserved.get(catalogVariantId) ?? 0),
          })),
          reservationSummary: {
            status: resolveReservationStatus(
              requiredBySalesOrder.get(orderId) ?? 0,
              reservedBySalesOrder.get(orderId) ?? 0,
            ),
            reservationIds: reservationItems.map((item) => item.id),
            reservations: reservationItems,
          },
          inboundSummary,
        },
      }
    })
  },
}

export const enrichers: ResponseEnricher[] = [salesOrderInventoryEnricher]
