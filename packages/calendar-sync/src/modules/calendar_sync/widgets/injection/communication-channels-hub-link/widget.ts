import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import CommunicationChannelsHubLinkWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'calendar_sync.injection.communication-channels-hub-link',
    title: 'Calendar Hub link notice',
    description: 'Points users on Communication Channels to Calendar Hub for calendar connections.',
    features: ['calendar_sync.connect'],
    priority: 100,
    enabled: true,
  },
  Widget: CommunicationChannelsHubLinkWidget,
}

export default widget
