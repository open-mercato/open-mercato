export const metadata = {
  requireAuth: true,
  requireFeatures: ['security.sudo.manage'],
  pageTitle: 'Create sudo rule',
  pageTitleKey: 'security.admin.sudo.form.title.create',
  breadcrumb: [
    { label: 'Security', labelKey: 'security.label' },
    { label: 'Sudo protection', labelKey: 'security.admin.sudo.title', href: '/backend/security/sudo' },
    { label: 'Create', labelKey: 'ui.actions.create' },
  ],
}
