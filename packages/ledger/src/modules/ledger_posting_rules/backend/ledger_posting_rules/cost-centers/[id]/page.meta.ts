export const metadata = {
  requireAuth: true,
  requireFeatures: ['ledger_posting_rules.cost_centers.manage'],
  pageTitle: 'Edit Cost Centre',
  pageTitleKey: 'ledger_posting_rules.cost_centers.edit.title',
  pageGroup: 'Posting Rules Engine',
  pageGroupKey: 'ledger_posting_rules.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Cost Centres', labelKey: 'ledger_posting_rules.cost_centers.list.title', href: '/backend/ledger_posting_rules/cost-centers' },
    { label: 'Edit', labelKey: 'ledger_posting_rules.cost_centers.edit.title' },
  ],
}
