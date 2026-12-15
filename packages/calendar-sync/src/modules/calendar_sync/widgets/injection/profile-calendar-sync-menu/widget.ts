import { InjectionPosition } from '@open-mercato/shared/modules/widgets/injection-position'
import type { InjectionMenuItemWidget } from '@open-mercato/shared/modules/widgets/injection'

const widget: InjectionMenuItemWidget = {
  metadata: {
    id: 'calendar_sync.injection.profile-calendar-sync-menu',
    title: 'Calendar sync profile menu item',
  },
  menuItems: [
    {
      id: 'calendar-sync-profile-link',
      labelKey: 'calendar_sync.connections.pageTitle',
      label: 'Calendar sync',
      icon: 'CalendarDays',
      href: '/backend/profile/calendar-sync',
      features: ['calendar_sync.connect'],
      placement: { position: InjectionPosition.After, relativeTo: 'communication-channels-profile-link' },
    },
  ],
}

export default widget
