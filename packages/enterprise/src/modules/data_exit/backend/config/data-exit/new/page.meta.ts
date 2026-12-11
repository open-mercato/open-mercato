export const metadata = {
  requireAuth: true,
  requireFeatures: ['data_exit.view'],
  pageTitle: 'New data exit',
  pageTitleKey: 'data_exit.form.title',
  pageGroup: 'Data & compliance',
  pageGroupKey: 'data_exit.settings.section',
  pageOrder: 901,
  pageContext: 'settings' as const,
  navHidden: true,
  breadcrumb: [
    { label: 'Data exit', labelKey: 'data_exit.title', href: '/backend/config/data-exit' },
    { label: 'New data exit', labelKey: 'data_exit.form.title' },
  ],
}
