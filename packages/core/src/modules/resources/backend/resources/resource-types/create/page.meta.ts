export const metadata = {
  requireAuth: true,
  requireFeatures: ['resources.manage_resources'],
  pageTitle: 'Add resource type',
  pageTitleKey: 'resources.resourceTypes.form.createTitle',
  pageGroup: 'Resource planning',
  pageGroupKey: 'resources.nav.group',
  icon: 'file-plus',
  breadcrumb: [
    { label: 'Resource types', labelKey: 'resources.resourceTypes.page.title', href: '/backend/resources/resource-types' },
    { label: 'Create', labelKey: 'common.create' },
  ],
}
