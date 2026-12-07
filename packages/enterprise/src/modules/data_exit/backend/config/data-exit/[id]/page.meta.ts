export const metadata = {
  requireAuth: true,
  requireFeatures: ['data_exit.view'],
  pageTitle: 'Data exit',
  pageTitleKey: 'data_exit.detail.title',
  pageGroup: 'Data & compliance',
  pageGroupKey: 'data_exit.settings.section',
  pageOrder: 902,
  pageContext: 'settings' as const,
  navHidden: true,
  breadcrumb: [
    { label: 'Data exit', labelKey: 'data_exit.title', href: '/backend/config/data-exit' },
    { label: 'Run', labelKey: 'data_exit.detail.breadcrumb' },
  ],
}
