import { InjectionPosition } from '@open-mercato/shared/modules/widgets/injection-position'
import type { InjectionMenuItemWidget } from '@open-mercato/shared/modules/widgets/injection'

const widget: InjectionMenuItemWidget = {
  metadata: {
    id: 'data_exit.injection.subject-export-menu',
    title: 'GDPR subject export sidebar link',
    features: ['data_exit.subject_export'],
  },
  menuItems: [
    {
      id: 'backend-config-data-exit-subject',
      label: 'GDPR subject export',
      labelKey: 'data_exit.subject.nav',
      href: '/backend/config/data-exit/subject',
      icon: 'user-check',
      groupId: 'data_exit.settings.section',
      groupLabel: 'Data & compliance',
      groupLabelKey: 'data_exit.settings.section',
      placement: {
        position: InjectionPosition.After,
        relativeTo: 'backend-config-data-exit',
      },
      features: ['data_exit.subject_export'],
    },
  ],
}

export default widget
