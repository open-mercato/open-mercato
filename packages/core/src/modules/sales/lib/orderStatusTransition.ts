import { randomUUID } from 'node:crypto'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCancelledOrderStatus } from '@open-mercato/shared/lib/sales/orderStatus'
import { buildFeatureNotificationFromType } from '../../notifications/lib/notificationBuilder'
import { resolveNotificationService } from '../../notifications/lib/notificationService'
import type { SalesOrder } from '../data/entities'
import { notificationTypes } from '../notifications'
import { normalizeOrderStatusValue } from './orderLifecycleEvents'

const logger = createLogger('sales')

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

export async function notifyStaffOfCreatedOrder(ctx: CommandRuntimeContext, order: SalesOrder): Promise<void> {
  try {
    const notificationService = resolveNotificationService(ctx.container)
    const typeDef = notificationTypes.find((type) => type.type === 'sales.order.created')
    if (!typeDef) return
    const totalAmount =
      order.grandTotalGrossAmount && order.currencyCode
        ? `${order.grandTotalGrossAmount} ${order.currencyCode}`
        : ''
    const totalDisplay = totalAmount ? ` (${totalAmount})` : ''
    const notificationInput = buildFeatureNotificationFromType(typeDef, {
      requiredFeature: 'sales.orders.manage',
      bodyVariables: {
        orderNumber: order.orderNumber,
        total: totalDisplay,
        totalAmount,
      },
      sourceEntityType: 'sales:order',
      sourceEntityId: order.id,
      linkHref: `/backend/sales/orders/${order.id}`,
    })
    // Bulk-import backfills opt out of the per-record notification fan-out (and its inline
    // e-mail delivery); interactive creates are unaffected.
    if (!ctx.bulkImport?.skipNotifications) {
      await notificationService.createForFeature(notificationInput, {
        tenantId: order.tenantId,
        organizationId: order.organizationId ?? null,
      })
    }
  } catch (err) {
    logger.error('sales.orders.create failed to create notification', { err })
  }
}
