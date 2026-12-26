export const metadata = {
  requireAuth: true,
  requireFeatures: ['resources.manage_resources'],
  pageTitle: 'Edit resource type',
  pageTitleKey: 'resources.resourceTypes.form.editTitle',
  pageGroup: 'Resource planning',
  pageGroupKey: 'resources.nav.group',
  icon: 'pencil',
  breadcrumb: [
    { label: 'Resource types', labelKey: 'resources.resourceTypes.page.title', href: '/backend/resources/resource-types' },
    { label: 'Edit', labelKey: 'common.edit' },
  ],
}
