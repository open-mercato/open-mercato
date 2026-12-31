export const metadata = {
  requireAuth: true,
  requireFeatures: ['security.sudo.manage'],
  pageTitle: 'Edit sudo rule',
  pageTitleKey: 'security.admin.sudo.form.title.edit',
  breadcrumb: [
    { label: 'Security', labelKey: 'security.label' },
    { label: 'Sudo protection', labelKey: 'security.admin.sudo.title', href: '/backend/security/sudo' },
    { label: 'Edit', labelKey: 'ui.actions.edit' },
  ],
}
