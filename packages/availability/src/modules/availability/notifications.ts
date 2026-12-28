import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'

/**
 * `availability.stock_lost_after_payment` is raised once per hold when `availability.commit` cannot
 * hold an order's stock any more (§9): the hold expired or was released before the order took it,
 * and the one fresh re-reserve found the stock gone. Sent to staff of the hold's organization with
 * `availability.policies.manage`.
 */
export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: 'availability.stock_lost_after_payment',
    module: 'availability',
    channels: ['in_app'],
    titleKey: 'availability.notifications.stockLostAfterPayment.title',
    bodyKey: 'availability.notifications.stockLostAfterPayment.body',
    icon: 'alert-triangle',
    severity: 'error',
    actions: [],
    expiresAfterHours: 168,
  },
]

export const stockLostAfterPaymentNotification = notificationTypes[0]
export default notificationTypes
