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
>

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

async function emitOrderLifecycleEvent(
  eventId: OrderLifecycleEventId,
  order: OrderLifecycleSubject,
  transition?: { previousStatus: string | null; status: string | null },
): Promise<void> {
  const payload = {
    id: order.id,
    orderId: order.id,
    orderNumber: order.orderNumber,
    ...(transition ?? {}),
    tenantId: order.tenantId,
    organizationId: order.organizationId,
  }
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

export async function emitOrderLifecycleEventsForTransition(input: OrderStatusTransition): Promise<void> {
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
    await emitOrderLifecycleEvent('sales.order.cancelled', input.order, transition)
  }
}

export async function emitOrderDeletedEvent(order: OrderLifecycleSubject): Promise<void> {
  await emitOrderLifecycleEvent('sales.order.deleted', order)
}
