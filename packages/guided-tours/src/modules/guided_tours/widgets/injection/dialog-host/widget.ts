import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import GuidedToursDialogHost from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'guided_tours.injection.dialog-host',
    title: 'Guided tours dialog host',
    description: 'Lazily loads the guided tours dialog when the help menu item is activated.',
    priority: 0,
    enabled: true,
  },
  Widget: GuidedToursDialogHost,
}

export default widget
