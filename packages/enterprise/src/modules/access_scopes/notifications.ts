import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'

export const RECORD_ASSIGNED_NOTIFICATION_TYPE = 'access_scopes.record_assignment.assigned'

export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: RECORD_ASSIGNED_NOTIFICATION_TYPE,
    module: 'access_scopes',
    channels: ['in_app', 'email'],
    titleKey: 'access_scopes.notifications.recordAssigned.title',
    bodyKey: 'access_scopes.notifications.recordAssigned.body',
    icon: 'user-check',
    severity: 'info',
    actions: [],
    expiresAfterHours: 168,
  },
]

export default notificationTypes
