import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'

export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: 'backups.run.completed',
    module: 'backups',
    channels: ['in_app'],
    titleKey: 'backups.notifications.completed.title',
    bodyKey: 'backups.notifications.body',
    icon: 'check-circle',
    severity: 'success',
    actions: [],
    linkHref: '/backend/config/backups',
  },
  {
    type: 'backups.run.failed',
    module: 'backups',
    channels: ['in_app'],
    titleKey: 'backups.notifications.failed.title',
    bodyKey: 'backups.notifications.body',
    icon: 'alert-circle',
    severity: 'error',
    actions: [],
    linkHref: '/backend/config/backups',
  },
]
