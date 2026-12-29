export const metadata = {
  requireAuth: true,
  requireFeatures: ['privacy.requests.view'],
  pageTitle: 'Privacy request detail',
  pageTitleKey: 'privacy.detail.title',
  pageContext: 'settings' as const,
  navHidden: true,
  breadcrumb: [
    { label: 'Privacy requests', labelKey: 'privacy.title', href: '/backend/config/privacy/requests' },
    { label: 'Privacy request detail', labelKey: 'privacy.detail.title' },
  ],
}
