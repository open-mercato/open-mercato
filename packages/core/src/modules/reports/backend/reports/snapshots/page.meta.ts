import React from 'react'

const snapshotsIcon = React.createElement(
  'svg',
  { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
  React.createElement('path', { d: 'M3 3v18h18' }),
  React.createElement('path', { d: 'M7 15l4-4 3 3 5-6' }),
)

// Child of Reports in the sidebar (shown when the Reports section is active).
export const metadata = {
  requireAuth: true,
  requireFeatures: ['reports.schedule'],
  pageTitle: 'Snapshots',
  pageTitleKey: 'reports.snapshots.nav.title',
  pageParent: '/backend/reports',
  pageOrder: 35,
  icon: snapshotsIcon,
  breadcrumb: [
    { label: 'Reports', labelKey: 'reports.nav.reports', href: '/backend/reports' },
    { label: 'Snapshots', labelKey: 'reports.snapshots.nav.title' },
  ],
}
