import { randomUUID } from 'node:crypto'
import type { EmitOptions as EventBusEmitOptions } from '@open-mercato/events/types'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCancelledOrderStatus } from '@open-mercato/shared/lib/sales/orderStatus'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildFeatureNotificationFromType } from '../../notifications/lib/notificationBuilder'
import { resolveNotificationService } from '../../notifications/lib/notificationService'
import type { SalesOrder } from '../data/entities'
import { emitSalesEvent } from '../events'
import { notificationTypes } from '../notifications'

const logger = createLogger('sales')

export type OrderLifecycleEventId =
  | 'sales.order.confirmed'
  | 'sales.order.cancelled'
  | 'sales.order.revived'
  | 'sales.order.deleted'

export type OrderLifecycleSubject = Pick<
  SalesOrder,
  'id' | 'orderNumber' | 'status' | 'tenantId' | 'organizationId'
> & Partial<Pick<SalesOrder, 'cancellationTransitionId'>>

export type OrderLifecycleEmitOptions = {
  requireCancelledEnqueue?: boolean
}

export type OrderStatusTransition = {
  order: OrderLifecycleSubject
  previousStatus: string | null
  restoredFromDeletion?: boolean
}

export function normalizeOrderStatusValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length ? trimmed : null
}

function buildOrderLifecyclePayload(
  eventId: OrderLifecycleEventId,
  order: OrderLifecycleSubject,
  transition?: { previousStatus: string | null; status: string | null },
) {
  const transitionId = eventId === 'sales.order.cancelled' ? order.cancellationTransitionId ?? null : null
  return {
    id: order.id,
    orderId: order.id,
    orderNumber: order.orderNumber,
    ...(transition ?? {}),
    ...(transitionId ? { transitionId } : {}),
    tenantId: order.tenantId,
    organizationId: order.organizationId,
  }
}

async function enqueueOrderCancelledEvent(
  order: OrderLifecycleSubject,
  transition: { previousStatus: string | null; status: string | null },
): Promise<void> {
  const payload = buildOrderLifecyclePayload('sales.order.cancelled', order, transition)
  const enqueueOnly: EventBusEmitOptions = {
    persistent: true,
    deliverInline: false,
    tenantId: order.tenantId,
    organizationId: order.organizationId,
  }
  try {
    await emitSalesEvent('sales.order.cancelled', payload, enqueueOnly)
  } catch (err) {
    logger.warn('order cancellation event enqueue failed', { orderId: order.id, err })
    reportTelemetryError(err, {
      module: 'sales',
      code: 'sales.order_cancelled_enqueue_failed',
      attributes: { eventId: 'sales.order.cancelled', orderId: order.id },
    })
    throw err
  }
}

async function emitOrderLifecycleEvent(
  eventId: OrderLifecycleEventId,
  order: OrderLifecycleSubject,
  transition?: { previousStatus: string | null; status: string | null },
): Promise<void> {
  const payload = buildOrderLifecyclePayload(eventId, order, transition)
  try {
    await emitSalesEvent(eventId, payload, {
      persistent: true,
      tenantId: order.tenantId,
      organizationId: order.organizationId,
    })
  } catch (err) {
    logger.warn('order lifecycle event emit failed', { eventId, orderId: order.id, err })
    reportTelemetryError(err, {
      module: 'sales',
      code: 'sales.order_lifecycle_emit_failed',
      attributes: { eventId, orderId: order.id },
    })
  }
}

/**
 * With `requireCancelledEnqueue`, `sales.order.cancelled` is enqueue-only and its rejection is
 * rethrown, so the caller answers only after the persistent queue accepted the event.
 */
export async function emitOrderLifecycleEventsForTransition(
  input: OrderStatusTransition,
  options?: OrderLifecycleEmitOptions,
): Promise<void> {
  const previousStatus = normalizeOrderStatusValue(input.previousStatus)
  const status = normalizeOrderStatusValue(input.order.status)
  const restoredFromDeletion = input.restoredFromDeletion === true
  if (!restoredFromDeletion && previousStatus === status) return
  const transition = { previousStatus, status }

  if ((isCancelledOrderStatus(previousStatus) || restoredFromDeletion) && !isCancelledOrderStatus(status)) {
    await emitOrderLifecycleEvent('sales.order.revived', input.order, transition)
  }
  if (status === 'confirmed') {
    await emitOrderLifecycleEvent('sales.order.confirmed', input.order, transition)
  }
  if (isCancelledOrderStatus(status)) {
    if (options?.requireCancelledEnqueue) {
      await enqueueOrderCancelledEvent(input.order, transition)
    } else {
      await emitOrderLifecycleEvent('sales.order.cancelled', input.order, transition)
    }
  }
}

/**
 * Enqueues `sales.order.cancelled` again for an order already cancelled: no status changes, so the
 * payload is built here, with the fenced expected status as `previousStatus` and the stored
 * cancellation identity. An order cancelled before that identity existed carries none.
 */
export async function emitOrderCancelledReplay(
  order: OrderLifecycleSubject,
  input: { previousStatus: string | null },
): Promise<void> {
  await enqueueOrderCancelledEvent(order, {
    previousStatus: normalizeOrderStatusValue(input.previousStatus),
    status: normalizeOrderStatusValue(order.status),
  })
}

export async function emitOrderDeletedEvent(order: OrderLifecycleSubject): Promise<void> {
  await emitOrderLifecycleEvent('sales.order.deleted', order)
}

export type OrderStatusTransitionSubject = Pick<SalesOrder, 'cancellationTransitionId' | 'staffNotificationDeferred'>

export type OrderStatusTransitionInput = {
  previousStatus: string | null | undefined
  nextStatus: string | null | undefined
  restoredFromDeletion?: boolean
}

export type OrderStatusTransitionOutcome = {
  notifyCreated: boolean
}

/**
 * Runs inside the transaction that writes the order status, under the row lock that path holds,
 * before the flush. Entering a cancelled status mints the cancellation identity carried as
 * `transitionId`; the first entry into `confirmed` claims the deferred staff notification.
 */
export function applyOrderStatusTransitionState(
  order: OrderStatusTransitionSubject,
  input: OrderStatusTransitionInput,
): OrderStatusTransitionOutcome {
  const previousStatus = normalizeOrderStatusValue(input.previousStatus)
  const nextStatus = normalizeOrderStatusValue(input.nextStatus)
  const restoredFromDeletion = input.restoredFromDeletion === true
  if (isCancelledOrderStatus(nextStatus) && (restoredFromDeletion || !isCancelledOrderStatus(previousStatus))) {
    order.cancellationTransitionId = randomUUID()
  }
  const enteredConfirmed = nextStatus === 'confirmed' && (restoredFromDeletion || previousStatus !== 'confirmed')
  if (enteredConfirmed && order.staffNotificationDeferred === true) {
    order.staffNotificationDeferred = false
    return { notifyCreated: true }
  }
  return { notifyCreated: false }
}

export const ORDER_STAFF_NOTIFICATION_REQUESTED_EVENT = 'sales.order.staff_notification.requested'

export type OrderCreatedStaffNotificationPayload = {
  orderId: string
  orderNumber: string
  grandTotalGrossAmount?: string | null
  currencyCode?: string | null
  tenantId: string
  organizationId?: string | null
}

type OrderNotificationEventBus = {
  emit: (event: string, payload: unknown, options?: EventBusEmitOptions) => Promise<void>
}

function resolveOrderNotificationEventBus(
  container: CommandRuntimeContext['container'] | undefined,
): OrderNotificationEventBus | null {
  if (!container || typeof container.resolve !== 'function') return null
  try {
    const candidate = container.resolve('eventBus') as Partial<OrderNotificationEventBus> | null | undefined
    return candidate && typeof candidate.emit === 'function'
      ? (candidate as OrderNotificationEventBus)
      : null
  } catch {
    return null
  }
}

export async function deliverOrderCreatedStaffNotification(
  resolver: Parameters<typeof resolveNotificationService>[0],
  payload: OrderCreatedStaffNotificationPayload,
  scope?: { tenantId?: string | null; organizationId?: string | null },
): Promise<void> {
  const tenantId = scope?.tenantId ?? payload.tenantId
  if (!tenantId) return
  const organizationId = scope?.organizationId !== undefined ? scope.organizationId : (payload.organizationId ?? null)
  const notificationService = resolveNotificationService(resolver)
  const typeDef = notificationTypes.find((type) => type.type === 'sales.order.created')
  if (!typeDef) return
  const totalAmount =
    payload.grandTotalGrossAmount && payload.currencyCode
      ? `${payload.grandTotalGrossAmount} ${payload.currencyCode}`
      : ''
  const totalDisplay = totalAmount ? ` (${totalAmount})` : ''
  const notificationInput = buildFeatureNotificationFromType(typeDef, {
    requiredFeature: 'sales.orders.manage',
    bodyVariables: {
      orderNumber: payload.orderNumber,
      total: totalDisplay,
      totalAmount,
    },
    sourceEntityType: 'sales:order',
    sourceEntityId: payload.orderId,
    linkHref: `/backend/sales/orders/${payload.orderId}`,
  })
  await notificationService.createForFeature(notificationInput, {
    tenantId,
    organizationId,
  })
}

export async function notifyStaffOfCreatedOrder(ctx: CommandRuntimeContext, order: SalesOrder): Promise<void> {
  // Bulk-import backfills opt out of the per-record notification fan-out (and its inline
  // e-mail delivery); interactive creates are unaffected.
  if (ctx.bulkImport?.skipNotifications) return

  const payload: OrderCreatedStaffNotificationPayload = {
    orderId: order.id,
    orderNumber: order.orderNumber,
    grandTotalGrossAmount: order.grandTotalGrossAmount ?? null,
    currencyCode: order.currencyCode ?? null,
    tenantId: order.tenantId,
    organizationId: order.organizationId ?? null,
  }

  try {
    const eventBus = resolveOrderNotificationEventBus(ctx.container)
    if (eventBus) {
      await eventBus.emit(ORDER_STAFF_NOTIFICATION_REQUESTED_EVENT, payload, {
        persistent: true,
        tenantId: order.tenantId,
        organizationId: order.organizationId ?? null,
      })
      return
    }

    await deliverOrderCreatedStaffNotification(ctx.container, payload, {
      tenantId: order.tenantId,
      organizationId: order.organizationId ?? null,
    })
  } catch (err) {
    logger.error('sales order staff notification failed', { err, orderId: order.id })
    reportTelemetryError(err, {
      module: 'sales',
      code: 'sales.order_created_notification_failed',
      attributes: { orderId: order.id },
    })
  }
}
