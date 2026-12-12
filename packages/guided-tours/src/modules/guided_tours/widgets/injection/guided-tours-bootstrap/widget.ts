import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import GuidedToursBootstrapWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'guided_tours.injection.bootstrap',
    title: 'Guided tours bootstrap',
    description: 'Fetches the guided tours runtime config and lazily loads the embedded or standalone tour runtime.',
    priority: 0,
    enabled: true,
  },
  Widget: GuidedToursBootstrapWidget,
}

export default widget
