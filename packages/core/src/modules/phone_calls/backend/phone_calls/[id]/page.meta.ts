export const metadata = {
  requireAuth: true,
  requireFeatures: ['phone_calls.view'],
  pageTitle: 'Phone call',
  pageTitleKey: 'phone_calls.detail.title',
  pageGroup: 'Communication',
  pageGroupKey: 'phone_calls.nav.group',
  breadcrumb: [
    { label: 'Phone Calls', labelKey: 'phone_calls.nav.calls', href: '/backend/phone_calls' },
    { label: 'Phone call', labelKey: 'phone_calls.detail.title' },
  ],
}
