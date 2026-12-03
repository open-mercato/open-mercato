import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import TeamsSetupWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'channel_teams.injection.integration-detail',
    title: 'Microsoft Teams setup',
    description: 'Bot messaging endpoint, setup steps, app package download and link counts.',
    features: ['channel_teams.configure'],
    priority: 40,
    enabled: true,
  },
  Widget: TeamsSetupWidget,
}

export default widget
