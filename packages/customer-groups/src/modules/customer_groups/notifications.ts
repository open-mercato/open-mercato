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
]

export const creditReinstatementRefusedNotification = notificationTypes[0]
export default notificationTypes
