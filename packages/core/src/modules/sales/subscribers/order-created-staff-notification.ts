import type { SubscriberContext } from '@open-mercato/events/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  deliverOrderCreatedStaffNotification,
  type OrderCreatedStaffNotificationPayload,
} from '../lib/orderLifecycleEvents'

const logger = createLogger('sales')

export const metadata = {
  event: 'sales.order.staff_notification.requested',
  persistent: true,
  id: 'sales:order-created-staff-notification',
}

export default async function handle(
  payload: OrderCreatedStaffNotificationPayload,
  ctx: Pick<SubscriberContext, 'resolve' | 'tenantId' | 'organizationId'>,
): Promise<void> {
  if (!payload || typeof payload.orderId !== 'string' || !payload.orderId || typeof payload.orderNumber !== 'string') {
    return
  }

  const trustedTenantId = typeof ctx.tenantId === 'string' && ctx.tenantId.length > 0 ? ctx.tenantId : null
  const tenantId = trustedTenantId ?? (typeof payload.tenantId === 'string' && payload.tenantId.length > 0 ? payload.tenantId : null)
  if (!tenantId) return
  const organizationId = trustedTenantId
    ? (ctx.organizationId ?? null)
    : (ctx.organizationId ?? payload.organizationId ?? null)

  try {
    await deliverOrderCreatedStaffNotification(ctx, payload, {
      tenantId,
      organizationId,
    })
  } catch (err) {
    logger.error('sales order staff notification failed', { err, orderId: payload.orderId })
    reportTelemetryError(err, {
      module: 'sales',
      code: 'sales.order_created_notification_failed',
      attributes: { orderId: payload.orderId },
    })
  }
}
