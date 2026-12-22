export const metadata = {
  requireAuth: true,
  requireAnyFeatures: ['sales.invoices.view', 'sales.invoices.manage'],
  pageTitle: 'Invoice',
  pageTitleKey: 'sales.billing.invoices.detail.entity',
  pageGroup: 'Sales',
  pageGroupKey: 'customers~sales.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Invoices', labelKey: 'sales.billing.invoices.title', href: '/backend/sales/invoices' },
  ],
} as const
