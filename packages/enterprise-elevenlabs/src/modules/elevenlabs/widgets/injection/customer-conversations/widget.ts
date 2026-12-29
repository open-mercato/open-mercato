import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import CustomerConversationsWidget, { type CustomerRecordContext, type CustomerRecordData } from './widget.client'

const widget: InjectionWidgetModule<CustomerRecordContext, CustomerRecordData> = {
  metadata: {
    id: 'elevenlabs.injection.customer-conversations',
    title: 'Voice conversations',
    description: 'Recent ElevenLabs voice conversations with this customer',
    features: ['elevenlabs.conversations.view'],
    priority: 60,
    enabled: true,
  },
  Widget: CustomerConversationsWidget,
}

export default widget
