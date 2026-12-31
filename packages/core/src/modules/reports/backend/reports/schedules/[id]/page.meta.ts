// Hidden from the sidebar; reached from the Schedules list (row click or "Edit").
export const metadata = {
  requireAuth: true,
  requireFeatures: ['reports.schedule'],
  pageTitle: 'Edit schedule',
  pageTitleKey: 'reports.schedules.form.editTitle',
  navHidden: true,
  breadcrumb: [
    { label: 'Reports', labelKey: 'reports.nav.reports', href: '/backend/reports' },
    { label: 'Schedules', labelKey: 'reports.schedules.nav.title', href: '/backend/reports/schedules' },
    { label: 'Edit schedule', labelKey: 'reports.schedules.form.editTitle' },
  ],
}
