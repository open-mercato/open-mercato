export const metadata = {
  requireAuth: true,
  requireAnyFeatures: ['sales.invoices.view', 'sales.invoices.manage'],
  pageTitle: 'Invoices',
  pageTitleKey: 'sales.billing.invoices.title',
  pageGroup: 'Sales',
  pageGroupKey: 'customers~sales.nav.group',
  pagePriority: 40,
  pageOrder: 92,
  icon: 'receipt-text',
  breadcrumb: [{ label: 'Invoices', labelKey: 'sales.billing.invoices.title' }],
} as const
