export const metadata = {
  requireAuth: true,
  requireFeatures: ['ledger.entries.post', 'ledger.accounts.view'],
  pageTitle: 'New Journal Entry',
  pageTitleKey: 'ledger.journal_entries.create.title',
  pageGroup: 'General Ledger',
  pageGroupKey: 'ledger.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Journal Entries', labelKey: 'ledger.journal_entries.page.title', href: '/backend/ledger/journal-entries' },
    { label: 'New Journal Entry', labelKey: 'ledger.journal_entries.create.title' },
  ],
}
