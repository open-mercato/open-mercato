import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import WorkflowCallStatusWidget, { type DeferredAgentSpotContext } from './widget.client'

const widget: InjectionWidgetModule<DeferredAgentSpotContext, unknown> = {
  metadata: {
    id: 'elevenlabs.injection.workflow-call-status',
    title: 'Voice call status',
    description: 'Live status (ringing, on call, ending) of the ElevenLabs conversation a workflow step waits for.',
    features: ['elevenlabs.conversations.view'],
    priority: 50,
    enabled: true,
  },
  Widget: WorkflowCallStatusWidget,
}

export default widget
