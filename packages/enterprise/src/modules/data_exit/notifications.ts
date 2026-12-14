import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'

export const DATA_EXIT_RUN_HREF = '/backend/config/data-exit/{sourceEntityId}'

export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: 'data_exit.run.completed',
    channels: ['in_app'],
    module: 'data_exit',
    titleKey: 'data_exit.notifications.completed.title',
    bodyKey: 'data_exit.notifications.completed.body',
    icon: 'archive',
    severity: 'success',
    actions: [{ id: 'view', labelKey: 'common.view', variant: 'outline', href: DATA_EXIT_RUN_HREF, icon: 'external-link' }],
    linkHref: DATA_EXIT_RUN_HREF,
    expiresAfterHours: 168,
  },
  {
    type: 'data_exit.run.failed',
    channels: ['in_app'],
    module: 'data_exit',
    titleKey: 'data_exit.notifications.failed.title',
    bodyKey: 'data_exit.notifications.failed.body',
    icon: 'archive-x',
    severity: 'error',
    actions: [{ id: 'view', labelKey: 'common.view', variant: 'outline', href: DATA_EXIT_RUN_HREF, icon: 'external-link' }],
    linkHref: DATA_EXIT_RUN_HREF,
    expiresAfterHours: 168,
  },
]

export default notificationTypes
