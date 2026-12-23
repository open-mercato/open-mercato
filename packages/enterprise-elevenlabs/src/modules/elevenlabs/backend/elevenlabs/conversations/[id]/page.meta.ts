export const metadata = {
  requireAuth: true,
  requireFeatures: ['elevenlabs.conversations.view'],
  pageTitle: 'Voice conversation',
  pageTitleKey: 'elevenlabs.conversation.entityType',
  pageContext: 'settings' as const,
  navHidden: true,
  breadcrumb: [
    { label: 'Integrations', labelKey: 'integrations.nav.title', href: '/backend/integrations' },
    { label: 'ElevenLabs', labelKey: 'elevenlabs.title', href: '/backend/integrations/elevenlabs' },
    { label: 'Voice conversation', labelKey: 'elevenlabs.conversation.entityType' },
  ],
}

export default metadata
