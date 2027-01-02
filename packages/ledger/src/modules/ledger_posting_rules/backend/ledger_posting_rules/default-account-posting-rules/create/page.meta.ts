export const metadata = {
  requireAuth: true,
  requireFeatures: ['ledger_posting_rules.cost_centers.manage'],
  pageTitle: 'Create Default Account Posting Rule',
  pageTitleKey: 'ledger_posting_rules.default_account_posting_rules.create.title',
  pageGroup: 'Posting Rules Engine',
  pageGroupKey: 'ledger_posting_rules.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Default Account Posting Rules', labelKey: 'ledger_posting_rules.default_account_posting_rules.list.title', href: '/backend/ledger_posting_rules/default-account-posting-rules' },
    { label: 'Create', labelKey: 'ledger_posting_rules.default_account_posting_rules.create.title' },
  ],
}
