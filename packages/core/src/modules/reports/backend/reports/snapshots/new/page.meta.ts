// Hidden from the sidebar; reached from the Snapshots list "New snapshot" action.
export const metadata = {
  requireAuth: true,
  requireFeatures: ['reports.schedule'],
  pageTitle: 'New Snapshot',
  pageTitleKey: 'reports.snapshots.new.pageTitle',
  navHidden: true,
  breadcrumb: [
    { label: 'Reports', labelKey: 'reports.nav.reports', href: '/backend/reports' },
    { label: 'Snapshots', labelKey: 'reports.snapshots.nav.title', href: '/backend/reports/snapshots' },
    { label: 'New Snapshot', labelKey: 'reports.snapshots.new.pageTitle' },
  ],
}
