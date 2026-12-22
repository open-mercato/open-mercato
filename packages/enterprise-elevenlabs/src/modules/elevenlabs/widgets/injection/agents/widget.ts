import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import AgentsTabWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'elevenlabs.injection.agents',
    title: 'ElevenLabs agents',
    description: 'Bind ElevenLabs voice agents to Open Mercato and provision their tools.',
    features: ['elevenlabs.view'],
    priority: 100,
    enabled: true,
  },
  Widget: AgentsTabWidget,
}

export default widget
