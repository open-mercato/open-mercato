import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { isTransientLockDbError } from '@open-mercato/shared/lib/db/pg-errors'
import { decimalToNumber, subtractDecimals } from '@open-mercato/shared/lib/decimal'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { systemAccessSubject } from '@open-mercato/shared/lib/access/subject'
import { E } from '#generated/entities.ids.generated'
import {
  loadInventoryBalances,
  loadInventoryReservations,
  type WarehouseInventoryBalance,
  type WarehouseInventoryReservation,
} from '@open-mercato/core/modules/wms/lib/inventoryRead'
import { emitWmsEvent } from '@open-mercato/core/modules/wms/events'
import { loadExplicitWarehouseIdForOrder } from '@open-mercato/core/modules/wms/lib/salesOrderWarehouseAssignment'
import { isBalanceReservable } from '@open-mercato/core/modules/wms/lib/inventoryPolicy'
import {
  resolvePrimaryWarehouseId,
  sortWarehouseAvailabilityForReservation,
  type WarehouseAvailability,
} from '@open-mercato/core/modules/wms/lib/primaryWarehousePolicy'
import { readWmsIntegrationToggle } from '@open-mercato/core/modules/wms/lib/wmsIntegrationToggles'
import { isCancelledOrderStatus } from '@open-mercato/shared/lib/sales/orderStatus'
<<<<<<< HEAD
=======
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  buildOrderStockDemand,
  buildReservedQuantityByVariant,
  demandFields,
  loadOrderStockUnits,
  resolveReservationStatus,
  type OrderStockDemand,
  type ReservationStatus,
  type SalesOrderLineRow,
} from './orderStockDemand'
import { withOrderHoldSlot } from './orderHoldConcurrency'
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))

const logger = createLogger('wms')

type EventContext = {
  tenantId?: string | null
  organizationId?: string | null
  databaseTenantInferred?: boolean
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
  return isCrudHttpError(error) && error.status === 409 && error.body?.error === 'insufficient_stock'
}

function isBalanceIntegrityViolationError(error: unknown): boolean {
  return isCrudHttpError(error) && error.status === 409 && error.body?.error === 'balance_integrity_violation'
}

function isInvalidReservationStateError(error: unknown): boolean {
  return isCrudHttpError(error) && error.status === 409 && error.body?.error === 'invalid_reservation_state'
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

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function getWarehouseId(balance: WarehouseInventoryBalance): string | null {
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
    tenantId: scope.tenantId,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  }
}

async function isInventoryAutomationEnabled(ctx: EventContext, tenantId: string): Promise<boolean> {
  return readWmsIntegrationToggle(ctx, 'wms_integration_sales_order_inventory', tenantId)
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
    accessSubject: systemAccessSubject(scope.tenantId, 'wms-sales-order-inventory-automation'),
    filters: { id: { $eq: orderId } },
    fields: ['id', 'order_number', 'status', 'fulfillment_status', 'tenant_id', 'organization_id'],
    page: { page: 1, pageSize: 1 },
  })
  return result.items[0] ?? null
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
  return isCancelledOrderStatus(order?.status) || isCancelledOrderStatus(order?.fulfillment_status)
}

const ORDER_LINE_PAGE_SIZE = 100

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
      accessSubject: systemAccessSubject(scope.tenantId, 'wms-sales-order-inventory-automation'),
      filters: { order_id: { $eq: orderId } },
      fields: ['id', ...demandFields, 'line_number'],
      sort: [{ field: 'line_number', dir: 'asc' as never }, { field: 'id', dir: 'asc' as never }],
      page: { page, pageSize: ORDER_LINE_PAGE_SIZE },
    })
    lines.push(...result.items)
    if (result.items.length < ORDER_LINE_PAGE_SIZE || lines.length >= result.total) break
    page += 1
  }
  return lines
}

function buildReservationCountByVariant(reservations: WarehouseInventoryReservation[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const reservation of reservations) {
    counts.set(reservation.catalogVariantId, (counts.get(reservation.catalogVariantId) ?? 0) + 1)
  }
  return counts
}

function buildWarehouseAvailability(
  balances: WarehouseInventoryBalance[],
): Map<string, WarehouseAvailability[]> {
  const now = new Date()
  const byVariant = new Map<string, Map<string, number>>()
  for (const balance of balances) {
    if (!isBalanceReservable(balance, now)) continue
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
<<<<<<< HEAD
): Promise<void> {
  if (!payload.orderId || !payload.tenantId || !payload.organizationId) return
  if (!(await isInventoryAutomationEnabled(ctx, payload.tenantId))) return

  const scope: Scope = {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  }
=======
  rawOrderId: string,
  work: (orderId: string) => Promise<T>,
): Promise<T> {
  const em = ctx.resolve<EntityManager>('em')
  const orderId = rawOrderId.toLowerCase()
  const key = `${ORDER_HOLD_LIFECYCLE_LOCK_PREFIX}${orderId}`
  return withOrderHoldSlot(em, key, () => runLockedOrderWork(em, key, orderId, work))
}

async function runLockedOrderWork<T>(
  em: EntityManager,
  key: string,
  orderId: string,
  work: (orderId: string) => Promise<T>,
): Promise<T> {
  const lockEm = em.fork({ disableContextResolution: true, useContext: false, disableTransactions: false })
  let started = false
  let acquired = false
  try {
    await lockEm.begin()
    started = true
    await lockEm.execute("select set_config('lock_timeout', '5000ms', true) where current_setting('lock_timeout') = '0'")
    await lockEm.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [key])
    acquired = true
    const result = await work(orderId)
    await lockEm.commit()
    return result
  } catch (error) {
    try {
      if (started) await lockEm.rollback()
    } catch (rollbackError) {
      logger.warn('[internal] order hold lifecycle lock rollback failed', {
        orderId,
        err: rollbackError,
      })
      getTelemetryRuntime()?.reportError(rollbackError, {
        module: 'wms_sales',
        code: 'wms_sales.order_hold_lock_rollback_failed',
        attributes: { orderId },
      })
    }
    if (!acquired && isTransientLockDbError(error)) throw new AdvisoryLockUnavailableError('transient_db', key, error)
    throw error
  }
}

async function loadOrderStockDemand(ctx: EventContext, orderId: string, scope: Scope): Promise<OrderStockDemand> {
  const lines = await loadOrderLinesViaQueryEngine(ctx, orderId, scope)
  const em = ctx.resolve<EntityManager>('em').fork()
  return buildOrderStockDemand(lines, await loadOrderStockUnits(em, scope, lines))
}

async function reserveMissingOrderHolds(
  ctx: EventContext,
  scope: Scope,
  order: SalesOrderRow & { id: string },
  options: { automation: OrderHoldAutomation; reservations?: WarehouseInventoryReservation[] },
): Promise<OrderStockDemand> {
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
  const em = ctx.resolve<EntityManager>('em').fork()
  const commandBus = ctx.resolve<CommandBus>('commandBus')
  const commandCtx = buildCommandContext(ctx, scope)
  const order = await loadOrderViaQueryEngine(ctx, payload.orderId, scope)
  if (!order || typeof order.id !== 'string') return
  if (!isReservableOrderStatus(order.status, order.fulfillment_status)) return

  const orderId = order.id
  const orderNumber = typeof order.order_number === 'string' ? order.order_number : null

  const [demand, orderReservations] = await Promise.all([
    loadOrderStockDemand(ctx, orderId, scope),
    options.reservations ?? loadInventoryReservations(em, 'order', orderId, scope),
  ])
  const { requiredByVariant } = demand
  if (requiredByVariant.size === 0) return demand

  const activeReservations = orderReservations.filter((reservation) => reservation.status === 'active')
  const reservedByVariant = buildReservedQuantityByVariant(activeReservations)
  const reservationCountByVariant = buildReservationCountByVariant(orderReservations)
  const balances = await loadInventoryBalances(em, Array.from(requiredByVariant.keys()), scope)
  const availabilityByVariant = buildWarehouseAvailability(balances)
  const [primaryWarehouseId, assignedWarehouseId] = await Promise.all([
    resolvePrimaryWarehouseId(em, scope),
    loadExplicitWarehouseIdForOrder(em, orderId, scope),
  ])
  const preferredWarehouseId = assignedWarehouseId ?? primaryWarehouseId
  const shortfalls: ReservationShortfallLine[] = []

  for (const [variantId, requiredQuantity] of requiredByVariant.entries()) {
    let reservedQuantity = reservedByVariant.get(variantId) ?? 0
    let priorReservationCount = reservationCountByVariant.get(variantId) ?? 0
    const rejectedQuantities = new Map<string, number>()
    const plan = (availability: Map<string, WarehouseAvailability[]>) =>
      sortWarehouseAvailabilityForReservation(
        (availability.get(variantId) ?? []).filter(({ warehouseId, available }) =>
          (!assignedWarehouseId || warehouseId === assignedWarehouseId) &&
          available < (rejectedQuantities.get(warehouseId) ?? Infinity),
        ),
        preferredWarehouseId,
      )
    let candidates = plan(availabilityByVariant)
    while (candidates.length && requiredQuantity > reservedQuantity) {
      const bucket = candidates.shift()
      if (!bucket) break
      const reserveQuantity = Number(Math.min(requiredQuantity - reservedQuantity, bucket.available).toFixed(4))
      if (reserveQuantity <= 0) continue
      try {
        await commandBus.execute('wms.inventory.reserve', {
          input: {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            warehouseId: bucket.warehouseId,
            catalogVariantId: variantId,
            quantity: reserveQuantity,
            sourceType: 'order',
            sourceId: orderId,
            priorReservationCount,
            requiredQuantity,
            metadata: {
              automation: 'sales.order.confirmed',
              orderId,
              orderNumber,
              catalogVariantId: variantId,
            },
          },
          ctx: commandCtx,
        })

        reservedQuantity = Number((reservedQuantity + reserveQuantity).toFixed(4))
        priorReservationCount += 1
      } catch (error) {
        if (isCrudHttpError(error) && error.status === 409 && error.body?.error === 'reservation_demand_already_covered') {
          reservedQuantity = requiredQuantity
          break
        }
        if (!isInsufficientStockError(error)) throw error
        rejectedQuantities.set(bucket.warehouseId, rejectedQuantities.has(bucket.warehouseId) ? 0 : reserveQuantity)
        const fresh = ctx.resolve<EntityManager>('em').fork()
        const [latestBalances, latestRows] = await Promise.all([
          loadInventoryBalances(fresh, [variantId], scope),
          loadInventoryReservations(fresh, 'order', orderId, scope),
        ])
        const variantRows = latestRows.filter((row) => row.catalogVariantId === variantId)
        priorReservationCount = variantRows.length
        reservedQuantity = buildReservedQuantityByVariant(variantRows.filter((row) => row.status === 'active')).get(variantId) ?? 0
        candidates = plan(buildWarehouseAvailability(latestBalances))
      }
    }

    if (requiredQuantity > reservedQuantity) {
      shortfalls.push({
        catalogVariantId: variantId,
        requiredQuantity,
        reservedQuantity,
        shortfallQuantity: Number((requiredQuantity - reservedQuantity).toFixed(4)),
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
<<<<<<< HEAD
=======
    }, organizationEventScope(scope))
  }
  return demand
}

async function releaseActiveOrderHolds(
  ctx: EventContext,
  scope: Scope,
  orderId: string,
  options: { reason: OrderHoldReleaseReason },
): Promise<void> {
  const em = ctx.resolve<EntityManager>('em').fork()
  const commandBus = ctx.resolve<CommandBus>('commandBus')
  const commandCtx = buildCommandContext(ctx, scope)
  const activeReservations = await loadInventoryReservations(em, 'order', orderId, scope, 'active')

  for (const reservation of activeReservations) {
    try {
      await commandBus.execute('wms.inventory.release', {
        input: {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          reservationId: reservation.id,
          reason: options.reason,
          metadata: {
            automation: options.reason,
            orderId,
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
      }, organizationEventScope(scope)).catch(() => undefined)
    }
  }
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
  await withOrderHoldLifecycleLock(ctx, payload.orderId, async (orderId) => {
    const order = await loadOrderViaQueryEngine(ctx, orderId, scope)
    if (!order || typeof order.id !== 'string') return
    if (!isReservableOrderStatus(order.status, order.fulfillment_status)) return
    await reserveMissingOrderHolds(ctx, scope, { ...order, id: order.id }, {
      automation: 'sales.order.confirmed',
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
    })
  }
}

export async function rerunOrderReservations(
  ctx: EventContext,
  scope: Scope,
  salesOrderId: string,
): Promise<
  | { outcome: 'missing' | 'cancelled' | 'ineligible' }
  | { outcome: 'checked'; status: ReservationStatus; unitMismatch: boolean }
> {
  if (!(await isInventoryAutomationEnabled(ctx, scope.tenantId))) return { outcome: 'ineligible' }
  return withOrderHoldLifecycleLock(ctx, salesOrderId, async (orderId) => {
    const order = await loadOrderViaQueryEngine(ctx, orderId, scope)
    if (!order?.id) return { outcome: 'missing' }
    if (isCancelledOrderStatus(order.status) || isCancelledOrderStatus(order.fulfillment_status)) {
      return { outcome: 'cancelled' }
    }
    if (isOrderClosedForHolds(order)) return { outcome: 'ineligible' }
    const confirmed = isReservableOrderStatus(order.status, order.fulfillment_status)
    const em = ctx.resolve<EntityManager>('em')
    const reservations = await loadInventoryReservations(em.fork(), 'order', orderId, scope)
    const canReserve = confirmed || reservations.some((row) => row.status === 'released' && wasReleasedByOrderLifecycle(row))
    const demand = canReserve
      ? await reserveMissingOrderHolds(ctx, scope, { ...order, id: order.id }, {
          automation: confirmed ? 'sales.order.confirmed' : 'sales.order.revived',
          reservations,
        })
      : await loadOrderStockDemand(ctx, orderId, scope)
    const active = canReserve
      ? await loadInventoryReservations(em.fork(), 'order', orderId, scope, 'active')
      : reservations.filter((row) => row.status === 'active')
    return {
      outcome: 'checked',
      status: resolveReservationStatus(demand, buildReservedQuantityByVariant(active)),
      unitMismatch: demand.unresolvedUnitVariantIds.size > 0,
    }
  })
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
  let lockFailure: AdvisoryLockUnavailableError | undefined

  for (;;) {
    let orderItems: SalesOrderRow[]
    try {
      const result = await queryEngine.query<SalesOrderRow>(E.sales.sales_order, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        accessSubject: systemAccessSubject(scope.tenantId, 'wms-sales-order-inventory-automation'),
        filters: { status: { $eq: 'confirmed' } },
        fields: ['id', 'status', 'fulfillment_status'],
        page: { page, pageSize: REEVAL_ORDER_PAGE_SIZE },
      })
      orderItems = result.items
    } catch {
      break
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
              accessSubject: systemAccessSubject(scope.tenantId, 'wms-sales-order-inventory-automation'),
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
        } catch (error) {
          if (error instanceof AdvisoryLockUnavailableError) lockFailure ??= error
        }
      }
    }

    if (orderItems.length < REEVAL_ORDER_PAGE_SIZE) break
    page += 1
  }
  if (lockFailure) throw lockFailure
}

const ORDER_HOLD_LIFECYCLE_LOCK_PREFIX = 'wms_sales_order_hold_lifecycle:'

async function withOrderHoldLifecycleLock<T>(
  ctx: EventContext,
  orderId: string,
  work: () => Promise<T>,
): Promise<T> {
  const lockEm = ctx.resolve<EntityManager>('em').fork()
  await lockEm.begin()
  try {
    await lockEm.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
      `${ORDER_HOLD_LIFECYCLE_LOCK_PREFIX}${orderId}`,
    ])
    const result = await work()
    await lockEm.commit()
    return result
  } catch (error) {
    try {
      await lockEm.rollback()
    } catch (rollbackError) {
      logger.warn('[internal] order hold lifecycle lock rollback failed', {
        orderId,
        err: rollbackError,
      })
      getTelemetryRuntime()?.reportError(rollbackError, {
        module: 'wms_sales',
        code: 'wms_sales.order_hold_lock_rollback_failed',
        attributes: { orderId },
      })
    }
    throw error
  }
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function resolveLifecycleTarget(
  payload: SalesOrderLifecyclePayload,
  ctx: EventContext,
): { orderId: string; scope: Scope } | null {
  const orderId = readNonEmptyString(payload.orderId)
  const trustedTenantId = readNonEmptyString(ctx.tenantId)
  const tenantId = trustedTenantId ?? readNonEmptyString(payload.tenantId)
  const organizationId = trustedTenantId
    ? readNonEmptyString(ctx.organizationId)
    : readNonEmptyString(payload.organizationId)
  if (!orderId || !tenantId || !organizationId) return null
  return { orderId, scope: { tenantId, organizationId } }
}

async function runOrderHoldLifecycleHandler(
  eventId: 'sales.document.totals.calculated',
  payload: SalesOrderLifecyclePayload,
  ctx: EventContext,
  work: (orderId: string, scope: Scope) => Promise<void>,
): Promise<void> {
  const target = resolveLifecycleTarget(payload, ctx)
  if (!target) {
    logger.debug('[internal] order hold lifecycle handler skipped an incomplete payload', { eventId })
    return
  }
  const { orderId, scope } = target
  try {
    if (!(await isInventoryAutomationEnabled(ctx, scope.tenantId))) return
    await withOrderHoldLifecycleLock(ctx, orderId, (lockedOrderId) => work(lockedOrderId, scope))
  } catch (error) {
    logger.error('[internal] order hold lifecycle handler failed', {
      err: error,
      eventId,
      orderId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'wms_sales',
      code: 'wms_sales.order_hold_lifecycle_failed',
      attributes: {
        eventId,
        orderId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
    })
    throw error
  }
}

<<<<<<< HEAD
=======
/**
 * `sales.order.deleted`: releases the order's active `order` holds, but only when the order
 * row is gone. A delivery that arrives after the undo restored the order does nothing.
 */
export async function releaseInventoryForDeletedOrder(
  payload: SalesOrderLifecyclePayload,
  ctx: EventContext,
): Promise<void> {
  await runOrderHoldLifecycleHandler('sales.order.deleted', payload, ctx, async (orderId, scope) => {
    const order = await loadOrderViaQueryEngine(ctx, orderId, scope)
    if (order) {
      logger.debug('[internal] order hold release skipped a delete of an order that exists again', {
        orderId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      return
    }
    await releaseActiveOrderHolds(ctx, scope, orderId, { reason: 'sales.order.deleted' })
  })
}

const LIFECYCLE_RELEASE_REASONS: ReadonlySet<string> = new Set<OrderHoldReleaseReason>([
  'sales.order.cancelled',
  'sales.order.deleted',
])

function isOrderClosedForHolds(order: SalesOrderRow): boolean {
  if (isCancelledOrderStatus(order.status) || isCancelledOrderStatus(order.fulfillment_status)) return true
  return [order.status, order.fulfillment_status].some((value) => value?.trim().toLowerCase() === 'fulfilled')
}

function wasReleasedByOrderLifecycle(reservation: WarehouseInventoryReservation): boolean {
  const metadata = reservation.metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false
  const releasedReason = (metadata as Record<string, unknown>).releasedReason
  return typeof releasedReason === 'string' && LIFECYCLE_RELEASE_REASONS.has(releasedReason)
}

/**
 * `sales.order.revived` (a revival out of a cancelled status, or the restore of a deleted
 * order): holds again the stock the lifecycle automation released. Acts on the order row read
 * under the lock, never on the event's status fields; an order that never held stock, whose
 * holds staff released by hand, or whose fulfillment is cancelled or fulfilled, gets nothing
 * (RL-24). Short stock holds what is free and emits one `wms.inventory.reservation_shortfall`;
 * the order is never cancelled or blocked (RL-25).
 */
export async function reholdInventoryForRevivedOrder(
  payload: SalesOrderLifecyclePayload,
  ctx: EventContext,
): Promise<void> {
  await runOrderHoldLifecycleHandler('sales.order.revived', payload, ctx, async (orderId, scope) => {
    const order = await loadOrderViaQueryEngine(ctx, orderId, scope)
    if (!order || typeof order.id !== 'string' || isOrderClosedForHolds(order)) return
    const em = ctx.resolve<EntityManager>('em').fork()
    const releasedReservations = await loadInventoryReservations(em, 'order', order.id, scope, 'released')
    if (!releasedReservations.some(wasReleasedByOrderLifecycle)) {
      logger.debug('[internal] order hold re-hold skipped an order whose holds the lifecycle did not release', {
        orderId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      return
    }
    await reserveMissingOrderHolds(ctx, scope, { ...order, id: order.id }, {
      automation: 'sales.order.revived',
    })
  })
}

>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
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
<<<<<<< HEAD
  const order = await loadOrderViaQueryEngine(ctx, payload.orderId, scope)
  if (order && !isCancelledOrderStatus(order.status) && !isCancelledOrderStatus(order.fulfillment_status)) return
  const em = ctx.resolve<EntityManager>('em').fork()
  const commandBus = ctx.resolve<CommandBus>('commandBus')
  const commandCtx = buildCommandContext(ctx, scope)
  const activeReservations = await loadInventoryReservations(em, 'order', payload.orderId, scope, 'active')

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
=======
  await withOrderHoldLifecycleLock(ctx, payload.orderId, async (orderId) => {
    const order = await loadOrderViaQueryEngine(ctx, orderId, scope)
    if (order && !isCancelledOrderStatus(order.status) && !isCancelledOrderStatus(order.fulfillment_status)) return
    await releaseActiveOrderHolds(ctx, scope, orderId, { reason: 'sales.order.cancelled' })
  })
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
}

type SalesDocumentTotalsPayload = {
  documentKind?: string | null
  documentId?: string | null
  tenantId?: string | null
  organizationId?: string | null
}

function isAllocatedReservation(reservation: WarehouseInventoryReservation): boolean {
  const metadata = reservation.metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false
  return (metadata as { allocationState?: unknown }).allocationState === 'allocated'
}

export async function reconcileInventoryForUpdatedOrder(
  payload: SalesDocumentTotalsPayload,
  ctx: EventContext,
): Promise<void> {
  if (payload.documentKind !== 'order') return
  await runOrderHoldLifecycleHandler(
    'sales.document.totals.calculated',
    { ...payload, orderId: payload.documentId },
    ctx,
    (orderId, scope) => trimExcessOrderHolds(ctx, scope, orderId),
  )
}

async function trimExcessOrderHolds(ctx: EventContext, scope: Scope, orderId: string): Promise<void> {
  const em = ctx.resolve<EntityManager>('em').fork()
  const activeReservations = await loadInventoryReservations(em, 'order', orderId, scope, 'active')
  if (activeReservations.length === 0) return

  const order = await loadOrderViaQueryEngine(ctx, orderId, scope)
  if (!order || typeof order.id !== 'string') return
  if (!isReservableOrderStatus(order.status, order.fulfillment_status)) return

  const { requiredByVariant, unresolvedUnitVariantIds } = await loadOrderStockDemand(ctx, orderId, scope)
  const reservedByVariant = buildReservedQuantityByVariant(activeReservations)
  const allocatedVariantIds = new Set(
    activeReservations.filter(isAllocatedReservation).map((reservation) => reservation.catalogVariantId),
  )
  const excessByVariant = new Map<string, number>()
  for (const [variantId, reservedQuantity] of reservedByVariant.entries()) {
    if (allocatedVariantIds.has(variantId) || unresolvedUnitVariantIds.has(variantId)) continue
    const excess = decimalToNumber(subtractDecimals(reservedQuantity, requiredByVariant.get(variantId) ?? 0))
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
      excessByVariant.set(reservation.catalogVariantId, decimalToNumber(subtractDecimals(excessRemaining, trimQuantity)))
    } catch (error) {
      if (!isInvalidReservationStateError(error) && !isBalanceIntegrityViolationError(error)) throw error
    }
  }
}
