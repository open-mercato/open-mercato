import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import GuidedToursProfileMenu from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'guided_tours.injection.profile-menu',
    title: 'Guided tours profile menu item',
    features: ['guided_tours.view'],
  },
  Widget: GuidedToursProfileMenu,
}

export default widget
