export const metadata = {
  requireAuth: true,
  requireFeatures: ['resources.manage_resources'],
  pageTitle: 'Create resource',
  pageTitleKey: 'resources.resources.form.createTitle',
  pageGroup: 'Resource planning',
  pageGroupKey: 'resources.nav.group',
  pageOrder: 31.1,
  icon: 'file-plus',
  breadcrumb: [
    { label: 'Resources', labelKey: 'resources.resources.page.title', href: '/backend/resources/resources' },
    { label: 'Create', labelKey: 'common.create' },
  ],
}
