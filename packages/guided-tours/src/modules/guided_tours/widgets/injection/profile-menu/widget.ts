import { InjectionPosition } from '@open-mercato/shared/modules/widgets/injection-position'
import type { InjectionMenuItemWidget } from '@open-mercato/shared/modules/widgets/injection'
import { openGuidedToursDialog } from '../../../lib/dialog-event'

const widget: InjectionMenuItemWidget = {
  metadata: {
    id: 'guided_tours.injection.profile-menu',
    title: 'Guided tours profile menu item',
  },
  menuItems: [
    {
      id: 'guided-tours-profile-link',
      labelKey: 'guided_tours.menu.label',
      label: 'Guided tours',
      icon: 'Map',
      onClick: openGuidedToursDialog,
      features: ['guided_tours.view'],
      placement: { position: InjectionPosition.After, relativeTo: 'change-password' },
    },
  ],
}

export default widget
