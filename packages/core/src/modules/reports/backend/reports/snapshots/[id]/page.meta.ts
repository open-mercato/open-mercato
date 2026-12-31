// Hidden from the sidebar; reached from the Snapshots list (row click or "Edit").
export const metadata = {
  requireAuth: true,
  requireFeatures: ['reports.schedule'],
  pageTitle: 'Edit snapshot',
  pageTitleKey: 'reports.snapshots.form.editTitle',
  navHidden: true,
  breadcrumb: [
    { label: 'Reports', labelKey: 'reports.nav.reports', href: '/backend/reports' },
    { label: 'Snapshots', labelKey: 'reports.snapshots.nav.title', href: '/backend/reports/snapshots' },
    { label: 'Edit snapshot', labelKey: 'reports.snapshots.form.editTitle' },
  ],
}
