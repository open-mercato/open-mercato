import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import ConnectTeamsWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'channel_teams.injection.connect',
    title: 'Connect Microsoft Teams',
    description: 'Shows and manages the current user Microsoft Teams notification link.',
    features: ['channel_teams.connect'],
    priority: 100,
    enabled: true,
  },
  Widget: ConnectTeamsWidget,
}

export default widget
