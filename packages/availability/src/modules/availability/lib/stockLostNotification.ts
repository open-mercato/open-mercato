import { buildFeatureNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import type { NotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { stockLostAfterPaymentNotification } from '../notifications'

const logger = createLogger('availability').child({ component: 'stock-lost-notification' })

export type StockLostNotificationInput = {
  tenantId: string
  organizationId: string
  holdId: string
  orderId: string
  lostLineCount: number
}

/**
 * Tells staff of the hold's organization with `availability.policies.manage` that an order lost its
 * stock before it could hold it (§9). Sent once per hold, grouped by hold and linked to the order.
 * A failure is logged and reported, never thrown: it must not mask the shortfall event.
 */
export async function notifyStockLostAfterPayment(container: SoftResolver, input: StockLostNotificationInput): Promise<void> {
  try {
    if (!isModuleEnabled('notifications')) return
    const notifications = tryResolve<NotificationService>(container, 'notificationService')
    if (!notifications) return
    const type = stockLostAfterPaymentNotification
    await notifications.createForFeature(
      {
        ...buildFeatureNotificationFromType(type, {
          requiredFeature: 'availability.policies.manage',
          bodyVariables: { sellableCount: String(input.lostLineCount) },
          sourceEntityType: 'sales:sales_order',
          sourceEntityId: input.orderId,
          linkHref: isModuleEnabled('sales') ? `/backend/sales/orders/${input.orderId}` : undefined,
          groupKey: `${type.type}:${input.holdId}`,
        }),
        restrictRecipientsToOrganization: true,
      },
      { tenantId: input.tenantId, organizationId: input.organizationId },
    )
  } catch (err) {
    const attributes = { holdId: input.holdId, orderId: input.orderId }
    logger.warn('stock-lost notification failed', { ...attributes, err })
    try {
      getTelemetryRuntime()?.reportError(err, { module: 'availability', code: 'stock_lost_notification_failed', attributes })
    } catch (reportingError) {
      logger.warn('stock-lost notification error reporting failed', { ...attributes, err: reportingError })
    }
  }
}
