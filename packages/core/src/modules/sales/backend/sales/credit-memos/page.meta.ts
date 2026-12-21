export const metadata = {
  requireAuth: true,
  requireAnyFeatures: ['sales.credit_memos.view', 'sales.credit_memos.manage'],
  pageTitle: 'Credit memos',
  pageTitleKey: 'sales.billing.creditMemos.title',
  pageGroup: 'Sales',
  pageGroupKey: 'customers~sales.nav.group',
  pagePriority: 40,
  pageOrder: 94,
  icon: 'file-minus',
  breadcrumb: [{ label: 'Credit memos', labelKey: 'sales.billing.creditMemos.title' }],
} as const
