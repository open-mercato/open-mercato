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
  { id: 'elevenlabs.conversation.answered', label: 'ElevenLabs Conversation Answered', entity: 'conversation', category: 'lifecycle', clientBroadcast: true },
  { id: 'elevenlabs.conversation.declined', label: 'ElevenLabs Conversation Declined', entity: 'conversation', category: 'lifecycle', clientBroadcast: true },
  { id: 'elevenlabs.conversation.missed', label: 'ElevenLabs Conversation Missed', entity: 'conversation', category: 'lifecycle', clientBroadcast: true },
  { id: 'elevenlabs.conversation.ended', label: 'ElevenLabs Conversation Ended', entity: 'conversation', category: 'lifecycle', clientBroadcast: true },
  { id: 'elevenlabs.conversation.failed', label: 'ElevenLabs Conversation Failed', entity: 'conversation', category: 'lifecycle', clientBroadcast: true },
  {
    id: 'elevenlabs.conversation.summarized',
    label: 'ElevenLabs Conversation Summarized',
    description: 'Post-call analysis (summary, data collection, transcript) of a completed conversation was stored.',
    entity: 'conversation',
    category: 'lifecycle',
    clientBroadcast: true,
  },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'elevenlabs',
  events,
})

export const emitElevenLabsEvent = eventsConfig.emit
export type ElevenLabsEventId = typeof events[number]['id']

export default eventsConfig
