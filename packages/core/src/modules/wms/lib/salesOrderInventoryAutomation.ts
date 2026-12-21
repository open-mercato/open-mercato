import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { FeatureTogglesService } from '@open-mercato/core/modules/feature_toggles/lib/feature-flag-check'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { E } from '#generated/entities.ids.generated'
import { InventoryBalance, InventoryReservation } from '../data/entities'
import { emitWmsEvent } from '../events'
import { loadExplicitWarehouseIdForOrder } from './salesOrderWarehouseAssignment'
import { isBalanceLocationReservable } from './inventoryPolicy'
import {
  resolvePrimaryWarehouseId,
  sortWarehouseAvailabilityForReservation,
  type WarehouseAvailability,
} from './primaryWarehousePolicy'
import { resolveWmsIntegrationToggleEnabled } from './wmsIntegrationToggles'

const logger = createLogger('wms')

type EventContext = {
  resolve: <T = unknown>(name: string) => T
}

type SalesOrderLifecyclePayload = {
  orderId?: string | null
  tenantId?: string | null
  organizationId?: string | null
}

type Scope = {
  tenantId: string
  organizationId: string
}

type ReservationShortfallLine = {
  catalogVariantId: string
  requiredQuantity: number
  reservedQuantity: number
  shortfallQuantity: number
}

function isInsufficientStockError(error: unknown): boolean {
  return error instanceof CrudHttpError && error.status === 409 && error.body?.error === 'insufficient_stock'
}

function isBalanceIntegrityViolationError(error: unknown): boolean {
  return error instanceof CrudHttpError && error.status === 409 && error.body?.error === 'balance_integrity_violation'
}

function isInvalidReservationStateError(error: unknown): boolean {
  return error instanceof CrudHttpError && error.status === 409 && error.body?.error === 'invalid_reservation_state'
}

type SalesOrderRow = {
  id?: string
  order_number?: string | null
  status?: string | null
  fulfillment_status?: string | null
  tenant_id?: string | null
  organization_id?: string | null
}

/** Only confirmed (non-fulfilled / non-cancelled) orders may receive re-reservations. */
export function isReservableOrderStatus(
  status?: string | null,
  fulfillmentStatus?: string | null,
): boolean {
  const normalized = (status ?? '').trim().toLowerCase()
  if (normalized !== 'confirmed') return false
  const fulfillment = (fulfillmentStatus ?? '').trim().toLowerCase()
  if (
    fulfillment === 'fulfilled' ||
    fulfillment === 'cancelled' ||
    fulfillment === 'canceled'
  ) {
    return false
  }
  return true
}

type SalesOrderLineRow = {
  id?: string
  kind?: string | null
  product_variant_id?: string | null
  quantity?: string | number | null
  line_number?: number | null
}

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function getWarehouseId(balance: InventoryBalance): string | null {
  const relation = balance.warehouse as { id?: string } | string | undefined
  if (typeof relation === 'string') return relation
  return typeof relation?.id === 'string' ? relation.id : null
}

function buildCommandContext(ctx: EventContext, scope: Scope): CommandRuntimeContext {
  return {
    container: {
      resolve: ctx.resolve,
    } as CommandRuntimeContext['container'],
    auth: null,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  }
}

async function isInventoryAutomationEnabled(ctx: EventContext, tenantId: string): Promise<boolean> {
  try {
    const featureTogglesService = ctx.resolve<FeatureTogglesService>('featureTogglesService')
    const em = ctx.resolve<EntityManager>('em')
    return resolveWmsIntegrationToggleEnabled(
      featureTogglesService,
      em,
      'wms_integration_sales_order_inventory',
      tenantId,
    )
  } catch {
    return true
  }
}

export async function loadOrderViaQueryEngine(
  ctx: EventContext,
  orderId: string,
  scope: Scope,
): Promise<SalesOrderRow | null> {
  // Read sales orders/lines via QueryEngine instead of importing the sales ORM
  // entity classes — keeps the WMS module decoupled from sales internals.
  // Sales mutations also flush their CRUD side effects synchronously through
  // the command bus before this subscriber fires, so the query_index/base
  // table is consistent at this point.
  const queryEngine = ctx.resolve<QueryEngine>('queryEngine')
  const result = await queryEngine.query<SalesOrderRow>(E.sales.sales_order, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    filters: { id: { $eq: orderId } },
    fields: ['id', 'order_number', 'status', 'fulfillment_status', 'tenant_id', 'organization_id'],
    page: { page: 1, pageSize: 1 },
  })
  return result.items[0] ?? null
}

// Mirrors the sales module's own cancelled-status check; WMS reads the status
// through QueryEngine rather than importing sales internals.
function isCancelledOrderStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false
  const normalized = status.trim()
  return normalized === 'canceled' || normalized === 'cancelled'
}

export async function isSalesOrderCancelled(
  payload: SalesOrderLifecyclePayload,
  ctx: EventContext,
): Promise<boolean> {
  if (!payload.orderId || !payload.tenantId || !payload.organizationId) return false
  const order = await loadOrderViaQueryEngine(ctx, payload.orderId, {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  })
  return isCancelledOrderStatus(order?.status)
}

async function loadOrderLinesViaQueryEngine(
  ctx: EventContext,
  orderId: string,
  scope: Scope,
): Promise<SalesOrderLineRow[]> {
  const queryEngine = ctx.resolve<QueryEngine>('queryEngine')
  const lines: SalesOrderLineRow[] = []
  let page = 1
  for (;;) {
    const result = await queryEngine.query<SalesOrderLineRow>(E.sales.sales_order_line, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      filters: { order_id: { $eq: orderId } },
      fields: ['id', 'kind', 'product_variant_id', 'quantity', 'line_number'],
      sort: [{ field: 'line_number', dir: 'asc' as never }],
      page: { page, pageSize: 100 },
    })
    lines.push(...result.items)
    if (result.items.length < 100) break
    page += 1
  }
  return lines
}

async function loadOrderReservations(
  em: EntityManager,
  orderId: string,
  scope: Scope,
  activeOnly = true,
): Promise<InventoryReservation[]> {
  return findWithDecryption(
    em,
    InventoryReservation,
    {
      sourceType: 'order',
      sourceId: orderId,
      ...(activeOnly ? { status: 'active' as const } : {}),
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    },
    { orderBy: { createdAt: 'asc' } },
    scope,
  )
}

async function loadBalances(
  em: EntityManager,
  variantIds: string[],
  scope: Scope,
): Promise<InventoryBalance[]> {
  if (variantIds.length === 0) return []
  return findWithDecryption(
    em,
    InventoryBalance,
    {
      catalogVariantId: { $in: variantIds },
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    },
    { populate: ['location'] },
    scope,
  )
}

function buildRequiredQuantityByVariant(lines: SalesOrderLineRow[]): Map<string, number> {
  const quantities = new Map<string, number>()
  for (const line of lines) {
    if (line.kind !== 'product' || !line.product_variant_id) continue
    const quantity = toNumber(line.quantity)
    if (quantity <= 0) continue
    quantities.set(
      line.product_variant_id,
      (quantities.get(line.product_variant_id) ?? 0) + quantity,
    )
  }
  return quantities
}

function buildReservedQuantityByVariant(reservations: InventoryReservation[]): Map<string, number> {
  const quantities = new Map<string, number>()
  for (const reservation of reservations) {
    quantities.set(
      reservation.catalogVariantId,
      (quantities.get(reservation.catalogVariantId) ?? 0) + toNumber(reservation.quantity),
    )
  }
  return quantities
}

function buildWarehouseAvailability(
  balances: InventoryBalance[],
): Map<string, WarehouseAvailability[]> {
  const byVariant = new Map<string, Map<string, number>>()
  for (const balance of balances) {
    // Staging/dock are inbound holding locations — availability for sales
    // reservation must ignore them so ASN receive re-eval does not claim
    // stock that putaway still needs to move into storage.
    if (!isBalanceLocationReservable(balance)) continue
    const warehouseId = getWarehouseId(balance)
    if (!warehouseId) continue
    const available =
      toNumber(balance.quantityOnHand) -
      toNumber(balance.quantityReserved) -
      toNumber(balance.quantityAllocated)
    if (available <= 0) continue

    const warehouseMap = byVariant.get(balance.catalogVariantId) ?? new Map<string, number>()
    warehouseMap.set(warehouseId, (warehouseMap.get(warehouseId) ?? 0) + available)
    byVariant.set(balance.catalogVariantId, warehouseMap)
  }

  const result = new Map<string, WarehouseAvailability[]>()
  for (const [variantId, warehouseMap] of byVariant.entries()) {
    result.set(
      variantId,
      Array.from(warehouseMap.entries()).map(([warehouseId, available]) => ({ warehouseId, available })),
    )
  }
  return result
}

export async function reserveInventoryForConfirmedOrder(
  payload: SalesOrderLifecyclePayload,
  ctx: EventContext,
): Promise<void> {
  if (!payload.orderId || !payload.tenantId || !payload.organizationId) return
  if (!(await isInventoryAutomationEnabled(ctx, payload.tenantId))) return

  const scope: Scope = {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  }
  const em = ctx.resolve<EntityManager>('em').fork()
  const commandBus = ctx.resolve<CommandBus>('commandBus')
  const commandCtx = buildCommandContext(ctx, scope)
  const order = await loadOrderViaQueryEngine(ctx, payload.orderId, scope)
  if (!order || typeof order.id !== 'string') return
  if (!isReservableOrderStatus(order.status, order.fulfillment_status)) return

  const orderId = order.id
  const orderNumber = typeof order.order_number === 'string' ? order.order_number : null

  const [lines, history] = await Promise.all([
    loadOrderLinesViaQueryEngine(ctx, orderId, scope),
    loadOrderReservations(em, orderId, scope, false),
  ])
  const activeReservations = history.filter((row) => row.status === 'active')
  const requiredByVariant = buildRequiredQuantityByVariant(lines)
  if (requiredByVariant.size === 0) return

  const reservedByVariant = buildReservedQuantityByVariant(activeReservations)
  const balances = await loadBalances(em, Array.from(requiredByVariant.keys()), scope)
  const availabilityByVariant = buildWarehouseAvailability(balances)
  const [primaryWarehouseId, assignedWarehouseId] = await Promise.all([
    resolvePrimaryWarehouseId(em, scope),
    loadExplicitWarehouseIdForOrder(em, orderId, scope),
  ])
  const preferredWarehouseId = assignedWarehouseId ?? primaryWarehouseId
  const shortfalls: ReservationShortfallLine[] = []

  for (const [variantId, requiredQuantity] of requiredByVariant.entries()) {
    let priorReservationCount = history.filter((row) => row.catalogVariantId === variantId).length
    let remainingQuantity = requiredQuantity - (reservedByVariant.get(variantId) ?? 0)
    if (remainingQuantity <= 0) continue

    let variantBuckets = availabilityByVariant.get(variantId) ?? []
    if (assignedWarehouseId) {
      variantBuckets = variantBuckets.filter(
        (bucket) => bucket.warehouseId === assignedWarehouseId,
      )
    }

    const warehouseAvailability = sortWarehouseAvailabilityForReservation(
      variantBuckets,
      preferredWarehouseId,
    )
    let reservedForVariant = 0
    try {
      for (const bucket of warehouseAvailability) {
        if (remainingQuantity <= 0) break
        const reserveQuantity = Math.min(remainingQuantity, bucket.available)
        if (reserveQuantity <= 0) continue

        await commandBus.execute('wms.inventory.reserve', {
          input: {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            warehouseId: bucket.warehouseId,
            catalogVariantId: variantId,
            quantity: reserveQuantity,
            priorReservationCount,
            requiredQuantity,
            sourceType: 'order',
            sourceId: orderId,
            metadata: {
              automation: 'sales.order.confirmed',
              orderId,
              orderNumber,
              catalogVariantId: variantId,
            },
          },
          ctx: commandCtx,
        })

        priorReservationCount += 1
        remainingQuantity -= reserveQuantity
        reservedForVariant += reserveQuantity
        bucket.available -= reserveQuantity
      }
    } catch (error) {
      if (error instanceof CrudHttpError && error.body?.error === 'reservation_demand_already_covered') continue
      if (!isInsufficientStockError(error)) throw error
    }

    if (remainingQuantity > 0.000001) {
      shortfalls.push({
        catalogVariantId: variantId,
        requiredQuantity,
        reservedQuantity: reservedForVariant + (reservedByVariant.get(variantId) ?? 0),
        shortfallQuantity: remainingQuantity,
      })
    }
  }

  if (shortfalls.length > 0) {
    await emitWmsEvent('wms.inventory.reservation_shortfall', {
      id: orderId,
      orderId,
      orderNumber,
      shortfalls,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
  }
}

type StockIncreasePayload = {
  catalogVariantId?: string | null
  tenantId?: string | null
  organizationId?: string | null
}

/**
 * Re-runs reservation automation for sales orders that include the received
 * catalog variant. Idempotent: reserveInventoryForConfirmedOrder only fills
 * remaining shortfall. No-ops when the sales integration toggle is off or
 * sales query peers are unavailable.
 *
 * Candidate discovery starts from currently reservable (confirmed,
 * non-terminal fulfillment) sales orders — not lifetime `sales_order_line`
 * history for the variant — then keeps only orders that still reference the
 * received catalog variant. That bounds work to the open order set.
 */
const REEVAL_ORDER_PAGE_SIZE = 500

export async function reevaluateReservationsAfterStockIncrease(
  payload: StockIncreasePayload,
  ctx: EventContext,
): Promise<void> {
  if (!payload.catalogVariantId || !payload.tenantId || !payload.organizationId) return
  if (!(await isInventoryAutomationEnabled(ctx, payload.tenantId))) return

  const scope: Scope = {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  }

  let queryEngine: QueryEngine
  try {
    queryEngine = ctx.resolve<QueryEngine>('queryEngine')
  } catch {
    // Sales module / query engine absent or unavailable — degrade gracefully.
    return
  }

  // Page reservable orders, then intersect with lines for this variant.
  // Process each page immediately (bounded memory); reserveInventoryForConfirmedOrder is idempotent.
  let page = 1

  for (;;) {
    let orderItems: SalesOrderRow[]
    try {
      const result = await queryEngine.query<SalesOrderRow>(E.sales.sales_order, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        filters: { status: { $eq: 'confirmed' } },
        fields: ['id', 'status', 'fulfillment_status'],
        page: { page, pageSize: REEVAL_ORDER_PAGE_SIZE },
      })
      orderItems = result.items
    } catch {
      return
    }

    if (orderItems.length === 0) break

    const reservableOrderIds = orderItems
      .filter((order) => isReservableOrderStatus(order.status, order.fulfillment_status))
      .map((order) => order.id)
      .filter((value): value is string => typeof value === 'string' && value.length > 0)

    if (reservableOrderIds.length > 0) {
      const matchingOrderIds = new Set<string>()
      let linePage = 1
      try {
        for (;;) {
          const lines = await queryEngine.query<SalesOrderLineRow & { order_id?: string | null }>(
            E.sales.sales_order_line,
            {
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              filters: {
                product_variant_id: { $eq: payload.catalogVariantId },
                order_id: { $in: reservableOrderIds },
              },
              fields: ['id', 'order_id', 'product_variant_id'],
              page: { page: linePage, pageSize: REEVAL_ORDER_PAGE_SIZE },
            },
          )
          for (const line of lines.items) {
            if (typeof line.order_id === 'string' && line.order_id.length > 0) {
              matchingOrderIds.add(line.order_id)
            }
          }
          if (lines.items.length < REEVAL_ORDER_PAGE_SIZE) break
          linePage += 1
        }
      } catch (error) {
        // Transient peer failure on one page must not abort later order pages.
        logger.warn('Reservation re-eval line lookup failed; continuing next page', {
          catalogVariantId: payload.catalogVariantId,
          page,
          orderCount: reservableOrderIds.length,
          error: error instanceof Error ? error.message : String(error),
        })
      }

      for (const orderId of matchingOrderIds) {
        try {
          await reserveInventoryForConfirmedOrder(
            {
              orderId,
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
            },
            ctx,
          )
        } catch {
          // Keep processing remaining orders; a single peer failure must not abort the batch.
        }
      }
    }

    if (orderItems.length < REEVAL_ORDER_PAGE_SIZE) break
    page += 1
  }
}

export async function releaseInventoryForCancelledOrder(
  payload: SalesOrderLifecyclePayload,
  ctx: EventContext,
): Promise<void> {
  if (!payload.orderId || !payload.tenantId || !payload.organizationId) return
  if (!(await isInventoryAutomationEnabled(ctx, payload.tenantId))) return

  const scope: Scope = {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  }
  const em = ctx.resolve<EntityManager>('em').fork()
  const commandBus = ctx.resolve<CommandBus>('commandBus')
  const commandCtx = buildCommandContext(ctx, scope)
  const activeReservations = await loadOrderReservations(em, payload.orderId, scope)

  for (const reservation of activeReservations) {
    try {
      await commandBus.execute('wms.inventory.release', {
        input: {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          reservationId: reservation.id,
          reason: 'sales.order.cancelled',
          metadata: {
            automation: 'sales.order.cancelled',
            orderId: payload.orderId,
          },
        },
        ctx: commandCtx,
      })
    } catch (error) {
      if (isInvalidReservationStateError(error)) continue
      if (!isBalanceIntegrityViolationError(error)) throw error
      void emitWmsEvent('wms.inventory.balance_drift', {
        id: reservation.id,
        balanceId: reservation.id,
        reservationId: reservation.id,
        field: 'quantityReserved',
        attemptedValue: null,
        clampedValue: null,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      }).catch(() => undefined)
    }
  }
}

function isAllocatedReservation(reservation: InventoryReservation): boolean {
  const metadata = reservation.metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false
  return (metadata as { allocationState?: unknown }).allocationState === 'allocated'
}

export async function reconcileInventoryForUpdatedOrder(payload: SalesOrderLifecyclePayload, ctx: EventContext) {
  const { orderId, tenantId, organizationId } = payload
  if (!orderId || !tenantId || !organizationId || !(await isInventoryAutomationEnabled(ctx, tenantId))) return
  const scope = { tenantId, organizationId }
  const em = ctx.resolve<EntityManager>('em').fork()
  const activeReservations = await loadOrderReservations(em, orderId, scope)
  if (activeReservations.length === 0) return

  const order = await loadOrderViaQueryEngine(ctx, orderId, scope)
  if (!order || typeof order.id !== 'string') return
  if (!isReservableOrderStatus(order.status, order.fulfillment_status)) return

  const lines = await loadOrderLinesViaQueryEngine(ctx, orderId, scope)
  const requiredByVariant = buildRequiredQuantityByVariant(lines)
  const reservedByVariant = buildReservedQuantityByVariant(activeReservations)
  const allocatedVariantIds = new Set(
    activeReservations.filter(isAllocatedReservation).map((reservation) => reservation.catalogVariantId),
  )
  const excessByVariant = new Map<string, number>()
  for (const [variantId, reservedQuantity] of reservedByVariant.entries()) {
    if (allocatedVariantIds.has(variantId)) continue
    const excess = reservedQuantity - (requiredByVariant.get(variantId) ?? 0)
    if (excess > 0.000001) excessByVariant.set(variantId, excess)
  }
  if (excessByVariant.size === 0) return

  const commandBus = ctx.resolve<CommandBus>('commandBus')
  const commandCtx = buildCommandContext(ctx, scope)
  /**
   * Trim each over-reserved reservation down to exactly what the order still needs instead
   * of releasing it in full and re-reserving the remainder: a full release would drop the
   * still-needed stock for the moment between the release and the replacement reservation,
   * during which another order (or a picker allocating this very reservation) could take it.
   * Passing `rejectIfAllocated` makes the release command recheck allocation state under the
   * same lock it takes on the reservation row, so a reservation that gets allocated in that
   * window is left alone rather than released.
   */
  for (const reservation of activeReservations) {
    const excessRemaining = excessByVariant.get(reservation.catalogVariantId) ?? 0
    if (excessRemaining <= 0.000001) continue

    const reservationQuantity = toNumber(reservation.quantity)
    const trimQuantity = Math.min(reservationQuantity, excessRemaining)
    try {
      await commandBus.execute('wms.inventory.release', {
        input: {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          reservationId: reservation.id,
          reason: 'sales.order.lines_changed',
          quantity: trimQuantity < reservationQuantity ? trimQuantity : undefined,
          rejectIfAllocated: true,
          metadata: {
            automation: 'sales.document.totals.calculated',
            orderId,
          },
        },
        ctx: commandCtx,
      })
      excessByVariant.set(reservation.catalogVariantId, excessRemaining - trimQuantity)
    } catch (error) {
      if (!isInvalidReservationStateError(error) && !isBalanceIntegrityViolationError(error)) throw error
    }
  }
}
