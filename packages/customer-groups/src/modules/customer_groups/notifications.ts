import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'

export const creditReinstatementRefusedNotification = {
  type: 'customer_groups.credit.reinstatement_refused',
  module: 'customer_groups',
  channels: ['in_app'],
  titleKey: 'customer_groups.notifications.creditReinstatementRefused.title',
  bodyKey: 'customer_groups.notifications.creditReinstatementRefused.body',
  icon: 'alert-triangle',
  severity: 'warning',
  actions: [],
} satisfies NotificationTypeDefinition

export const notificationTypes = [creditReinstatementRefusedNotification]
export default notificationTypes
