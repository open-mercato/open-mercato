export const metadata = {
  requireAuth: true,
  requireFeatures: ['catalog.variants.manage'],
  pageTitle: 'Edit variant',
  pageTitleKey: 'catalog.variants.form.editTitle',
  pageGroup: 'Catalog',
  pageGroupKey: 'catalog.nav.group',
  navHidden: true,
  breadcrumb: [
    {
      label: 'Products',
      labelKey: 'catalog.products.page.title',
      href: '/backend/catalog/products',
    },
  ],
}
