export const metadata = {
  requireAuth: true,
  requireAnyFeatures: ['sales.credit_memos.view', 'sales.credit_memos.manage'],
  pageTitle: 'Credit memo',
  pageTitleKey: 'sales.billing.creditMemos.detail.entity',
  pageGroup: 'Sales',
  pageGroupKey: 'customers~sales.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Credit memos', labelKey: 'sales.billing.creditMemos.title', href: '/backend/sales/credit-memos' },
  ],
} as const
