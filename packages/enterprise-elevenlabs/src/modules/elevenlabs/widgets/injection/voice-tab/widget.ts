import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import VoiceTabWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'elevenlabs.injection.voice-tab',
    title: 'Voice',
    description: 'Browser test calls for ElevenLabs-backed agents.',
    features: ['elevenlabs.conversations.start'],
    priority: 50,
    enabled: true,
  },
  Widget: VoiceTabWidget,
}

export default widget
