import type { EmitOptions as EventBusEmitOptions } from '@open-mercato/events/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCancelledOrderStatus } from '@open-mercato/shared/lib/sales/orderStatus'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { SalesOrder } from '../data/entities'
import { emitSalesEvent } from '../events'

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
