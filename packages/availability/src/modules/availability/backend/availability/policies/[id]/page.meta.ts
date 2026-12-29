export const metadata = {
  requireAuth: true,
  requireFeatures: ['availability.policies.view'],
  pageTitle: 'Edit Availability Policy',
  pageTitleKey: 'availability.policies.edit.title',
  breadcrumb: [
    { label: 'Availability Policies', labelKey: 'availability.policies.nav.title', href: '/backend/availability/policies' },
    { label: 'Edit', labelKey: 'availability.policies.edit.title' },
  ],
}
