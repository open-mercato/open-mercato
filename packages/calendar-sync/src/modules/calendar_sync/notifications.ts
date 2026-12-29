import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'

export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: 'calendar_sync.connection_failed',
    channels: ['in_app'],
    module: 'calendar_sync',
    titleKey: 'calendar_sync.notifications.connectionFailed.title',
    bodyKey: 'calendar_sync.notifications.connectionFailed.body',
    icon: 'calendar-x',
    severity: 'warning',
    actions: [
      {
        id: 'manage',
        labelKey: 'calendar_sync.notifications.connectionFailed.action',
        variant: 'outline',
        href: '/backend/profile/calendar-sync',
        icon: 'settings',
      },
    ],
    linkHref: '/backend/profile/calendar-sync',
    expiresAfterHours: 168,
  },
  {
    type: 'calendar_sync.privacy_changed_kept',
    channels: ['in_app'],
    module: 'calendar_sync',
    titleKey: 'calendar_sync.notifications.privacyChangedKept.title',
    bodyKey: 'calendar_sync.notifications.privacyChangedKept.body',
    icon: 'lock',
    severity: 'warning',
    actions: [
      {
        id: 'review',
        labelKey: 'calendar_sync.notifications.privacyChangedKept.action',
        variant: 'outline',
        href: '/backend/profile/calendar-sync',
        icon: 'external-link',
      },
    ],
    linkHref: '/backend/profile/calendar-sync',
    expiresAfterHours: 168,
  },
]

export default notificationTypes
