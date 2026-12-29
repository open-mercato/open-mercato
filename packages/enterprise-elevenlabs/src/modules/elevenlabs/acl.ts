export const features = [
  { id: 'elevenlabs.view', title: 'View ElevenLabs voice agent bindings', module: 'elevenlabs' },
  {
    id: 'elevenlabs.bindings.manage',
    title: 'Manage ElevenLabs voice agent bindings',
    module: 'elevenlabs',
    dependsOn: ['elevenlabs.view'],
  },
  {
    id: 'elevenlabs.conversations.start',
    title: 'Start ElevenLabs voice conversations',
    module: 'elevenlabs',
    dependsOn: ['elevenlabs.view'],
  },
  {
    id: 'elevenlabs.conversations.view',
    title: 'View ElevenLabs voice conversations',
    module: 'elevenlabs',
    dependsOn: ['elevenlabs.view'],
  },
]

export default features
