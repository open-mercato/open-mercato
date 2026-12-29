export const metadata = {
  requireAuth: true,
  requireFeatures: ['cart.carts.view'],
  pageTitle: 'Cart',
  pageTitleKey: 'cart.admin.detail.pageTitle',
  pageGroup: 'Ecommerce',
  pageGroupKey: 'cart.admin.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Carts', labelKey: 'cart.admin.list.pageTitle', href: '/backend/cart/carts' },
    { label: 'Cart', labelKey: 'cart.admin.detail.pageTitle' },
  ],
}
