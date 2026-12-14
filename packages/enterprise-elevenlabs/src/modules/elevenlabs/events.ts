import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  { id: 'elevenlabs.binding.created', label: 'ElevenLabs Agent Binding Created', entity: 'binding', category: 'crud' },
  { id: 'elevenlabs.binding.updated', label: 'ElevenLabs Agent Binding Updated', entity: 'binding', category: 'crud' },
  { id: 'elevenlabs.binding.deleted', label: 'ElevenLabs Agent Binding Deleted', entity: 'binding', category: 'crud' },
  {
    id: 'elevenlabs.conversation.requested',
    label: 'ElevenLabs Conversation Requested',
    entity: 'conversation',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  { id: 'elevenlabs.conversation.answered', label: 'ElevenLabs Conversation Answered', entity: 'conversation', category: 'lifecycle' },
  { id: 'elevenlabs.conversation.declined', label: 'ElevenLabs Conversation Declined', entity: 'conversation', category: 'lifecycle' },
  { id: 'elevenlabs.conversation.missed', label: 'ElevenLabs Conversation Missed', entity: 'conversation', category: 'lifecycle' },
  { id: 'elevenlabs.conversation.ended', label: 'ElevenLabs Conversation Ended', entity: 'conversation', category: 'lifecycle' },
  { id: 'elevenlabs.conversation.failed', label: 'ElevenLabs Conversation Failed', entity: 'conversation', category: 'lifecycle' },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'elevenlabs',
  events,
})

export const emitElevenLabsEvent = eventsConfig.emit
export type ElevenLabsEventId = typeof events[number]['id']

export default eventsConfig
