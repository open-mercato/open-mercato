import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'

export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: 'customer_groups.credit.reinstatement_refused',
    module: 'customer_groups',
    channels: ['in_app'],
    titleKey: 'customer_groups.notifications.creditReinstatementRefused.title',
    bodyKey: 'customer_groups.notifications.creditReinstatementRefused.body',
    icon: 'alert-triangle',
    severity: 'warning',
    actions: [],
  },
  {
    type: 'customer_groups.approval.requested',
    module: 'customer_groups',
    channels: ['in_app'],
    titleKey: 'customer_groups.notifications.approvalRequested.title',
    bodyKey: 'customer_groups.notifications.approvalRequested.body',
    icon: 'clipboard-check',
    severity: 'info',
    actions: [],
    expiresAfterHours: 336,
  },
  {
    type: 'customer_groups.credit.limit_exceeded',
    module: 'customer_groups',
    channels: ['in_app'],
    titleKey: 'customer_groups.notifications.creditLimitExceeded.title',
    bodyKey: 'customer_groups.notifications.creditLimitExceeded.body',
    icon: 'alert-triangle',
    severity: 'warning',
    actions: [],
    expiresAfterHours: 168,
  },
]

export const creditReinstatementRefusedNotification = notificationTypes[0]
export const approvalRequestedNotification = notificationTypes[1]
export const creditLimitExceededNotification = notificationTypes[2]
export default notificationTypes
