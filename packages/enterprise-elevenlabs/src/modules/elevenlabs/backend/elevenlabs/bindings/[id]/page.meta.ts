export const metadata = {
  requireAuth: true,
  requireFeatures: ['elevenlabs.view'],
  pageTitle: 'ElevenLabs agent binding',
  pageTitleKey: 'elevenlabs.detail.title',
  pageContext: 'settings' as const,
  navHidden: true,
  breadcrumb: [
    { label: 'Integrations', labelKey: 'integrations.nav.title', href: '/backend/integrations' },
    { label: 'ElevenLabs', labelKey: 'elevenlabs.title', href: '/backend/integrations/elevenlabs' },
    { label: 'Agent binding', labelKey: 'elevenlabs.detail.title' },
  ],
}

export default metadata
