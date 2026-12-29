import type { EntityManager } from '@mikro-orm/postgresql'
import type { ResponseEnricher, EnricherContext } from '@open-mercato/shared/lib/crud/response-enricher'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { E } from '#generated/entities.ids.generated'
import { formatCatalogVariantLabel } from '@open-mercato/core/modules/wms/lib/inventoryDisplayUi'
import { isBalanceReservable } from '@open-mercato/core/modules/wms/lib/inventoryPolicy'
import { resolvePrimaryWarehouseId } from '@open-mercato/core/modules/wms/lib/primaryWarehousePolicy'
import { loadExplicitAssignments } from '@open-mercato/core/modules/wms/lib/salesOrderWarehouseAssignment'
import {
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
import {
  buildOrderStockDemand,
  buildReservedQuantityByVariant,
  demandFields,
  loadOrderStockUnits,
  resolveReservationStatus,
  type ReservationStatus,
  type SalesOrderLineRow,
} from '../lib/orderStockDemand'

type EnricherScope = EnricherContext & { em: EntityManager }
type Scope = { organizationId: string; tenantId: string }

type SalesOrderRecord = Record<string, unknown> & { id?: string }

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

type SalesOrderWmsEnrichment = {
  _wms: {
    assignedWarehouseId: string | null
    assignedWarehouseName: string | null
    isExplicitlyAssigned: boolean
    stockSummary: Array<{
      catalogVariantId: string
      available: string
      reserved: string
      excess?: string
      unitMismatch?: boolean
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
  const lines: SalesOrderLineRow[] = []
  const pageSize = 100
  for (let page = 1; ; page += 1) {
    const result = await queryEngine.query<SalesOrderLineRow>(E.sales.sales_order_line, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      filters: { order_id: { $in: orderIds } },
      fields: ['id', 'order_id', ...demandFields, 'line_number'],
      sort: [{ field: 'line_number', dir: 'asc' as never }, { field: 'id', dir: 'asc' as never }],
      page: { page, pageSize },
    })
    lines.push(...result.items)
    if (result.items.length < pageSize || lines.length >= result.total) return lines
  }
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
  presenceGuard: {
    tables: [
      'wms_inventory_reservations',
      'wms_inventory_balances',
      'wms_warehouses',
      'wms_sales_order_warehouse_assignments',
      'wms_asns',
    ],
    emptyValue: EMPTY_ENRICHMENT,
    when: isSalesOrderInventoryEnabled,
    ttlMs: WMS_ENRICHER_CACHE_TTL_MS,
  },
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

    const em = context.em.fork()
    const scope = { organizationId: context.organizationId, tenantId: context.tenantId }

    const [lines, reservations] = await Promise.all([
      loadOrderLines(context, orderIds, scope),
      loadInventoryReservations(em, 'order', orderIds, scope),
    ])
    const activeReservationVariantIds = Array.from(new Set(
      reservations.filter((row) => row.status === 'active').map((row) => row.catalogVariantId),
    ))
    const variantIds = new Set(activeReservationVariantIds)
    for (const line of lines) {
      if (line.product_variant_id) variantIds.add(line.product_variant_id)
    }

    // inboundSummary is best-effort (raw ASN SQL); isolate so a missing table /
    // migration lag cannot reject the whole Promise.all and drop stock/reservation.
    const [balances, primaryWarehouseId, explicitAssignments, inboundSummary, stockUnits, variantLabelsById] =
      await Promise.all([
        loadInventoryBalances(em, Array.from(variantIds), scope),
        resolvePrimaryWarehouseId(em, scope),
        loadExplicitAssignments(em, orderIds, scope),
        loadInboundSummary(em, scope).catch(() => EMPTY_INBOUND_SUMMARY),
        loadOrderStockUnits(em, scope, lines),
        loadCatalogVariantLabelsByIds(context, activeReservationVariantIds, scope),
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

    const now = new Date()
    const variantAvailability = new Map<string, number>()
    const variantReserved = new Map<string, number>()
    const warehouseAvailability = new Map<string, Map<string, number>>()
    const warehouseReserved = new Map<string, Map<string, number>>()
    for (const balance of balances) {
      addToMap(variantReserved, balance.catalogVariantId, balance.quantityReserved)
      const warehouseId = typeof balance.warehouse === 'string' ? balance.warehouse : balance.warehouse?.id
      if (warehouseId) {
        const reserved = warehouseReserved.get(warehouseId) ?? new Map<string, number>()
        addToMap(reserved, balance.catalogVariantId, balance.quantityReserved)
        warehouseReserved.set(warehouseId, reserved)
      }
      if (!isBalanceReservable(balance, now)) continue
      const available = Number(balance.quantityOnHand) - Number(balance.quantityReserved) - Number(balance.quantityAllocated)
      if (available <= 0) continue
      addToMap(variantAvailability, balance.catalogVariantId, available)
      if (warehouseId) {
        const quantities = warehouseAvailability.get(warehouseId) ?? new Map<string, number>()
        addToMap(quantities, balance.catalogVariantId, available)
        warehouseAvailability.set(warehouseId, quantities)
      }
    }

    const linesByOrder = new Map<string, SalesOrderLineRow[]>()
    for (const line of lines) {
      const orderId = extractOrderIdFromLine(line)
      if (!orderId || !line.product_variant_id || (line.kind && line.kind !== 'product')) continue
      const orderLines = linesByOrder.get(orderId) ?? []
      orderLines.push(line)
      linesByOrder.set(orderId, orderLines)
    }

    const activeReservationsBySalesOrder = new Map<string, WarehouseInventoryReservation[]>()
    for (const reservation of reservations) {
      if (reservation.status !== 'active') continue
      const orderId = reservation.sourceId
      const activeReservations = activeReservationsBySalesOrder.get(orderId) ?? []
      activeReservations.push(reservation)
      activeReservationsBySalesOrder.set(orderId, activeReservations)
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
      const orderLines = linesByOrder.get(orderId) ?? []
      const demand = buildOrderStockDemand(orderLines, stockUnits)
      const held = buildReservedQuantityByVariant(reservationsForOrder)
      const variantIdsForOrder = new Set<string>()
      for (const line of orderLines) {
        if (line.product_variant_id) variantIdsForOrder.add(line.product_variant_id)
      }
      for (const variantId of held.keys()) variantIdsForOrder.add(variantId)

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
          stockSummary: Array.from(variantIdsForOrder, (catalogVariantId) => {
            const available = explicitWarehouseId ? warehouseAvailability.get(explicitWarehouseId) : variantAvailability
            const reserved = explicitWarehouseId ? warehouseReserved.get(explicitWarehouseId) : variantReserved
            const unresolved = demand.unresolvedUnitVariantIds.has(catalogVariantId)
            const excess = (held.get(catalogVariantId) ?? 0) - (demand.requiredByVariant.get(catalogVariantId) ?? 0)
            return {
              catalogVariantId,
              available: formatQuantity(available?.get(catalogVariantId) ?? 0),
              reserved: formatQuantity(reserved?.get(catalogVariantId) ?? 0),
              ...(unresolved ? { unitMismatch: true } : {}),
              ...(!unresolved && excess > 0.000001 ? { excess: formatQuantity(excess) } : {}),
            }
          }),
          reservationSummary: {
            status: resolveReservationStatus(demand, held),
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
