export const metadata = {
  requireAuth: true,
  requireFeatures: ['elevenlabs.bindings.manage'],
  pageTitle: 'Connect ElevenLabs agent',
  pageTitleKey: 'elevenlabs.wizard.title',
  pageContext: 'settings' as const,
  navHidden: true,
  breadcrumb: [
    { label: 'Integrations', labelKey: 'integrations.nav.title', href: '/backend/integrations' },
    { label: 'ElevenLabs', labelKey: 'elevenlabs.title', href: '/backend/integrations/elevenlabs' },
    { label: 'Connect agent', labelKey: 'elevenlabs.agents.connect' },
  ],
}

export default metadata
