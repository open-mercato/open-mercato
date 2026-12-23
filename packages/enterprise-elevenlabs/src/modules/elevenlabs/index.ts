export const metadata = {
  id: 'elevenlabs',
  title: 'ElevenLabs Voice Agents',
  description: 'Connects ElevenLabs Conversational AI agents to Open Mercato agents and tools.',
  requires: ['integrations', 'ai_assistant', 'agent_orchestrator', 'phone_calls'],
  optionalRequires: ['customers'],
}

export { features } from './acl'
