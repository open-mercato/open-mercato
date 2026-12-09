import React from 'react'

const subjectExportIcon = React.createElement(
  'svg',
  {
    width: 16,
    height: 16,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  },
  React.createElement('path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }),
  React.createElement('circle', { cx: 9, cy: 7, r: 4 }),
  React.createElement('path', { d: 'M19 8v6' }),
  React.createElement('path', { d: 'm16 11 3 3 3-3' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['data_exit.subject_export'],
  pageTitle: 'GDPR subject export',
  pageTitleKey: 'data_exit.subject.title',
  pageGroup: 'Data & compliance',
  pageGroupKey: 'data_exit.settings.section',
  pageOrder: 903,
  icon: subjectExportIcon,
  pageContext: 'settings' as const,
  navHidden: true,
  breadcrumb: [
    { label: 'Data exit', labelKey: 'data_exit.title', href: '/backend/config/data-exit' },
    { label: 'GDPR subject export', labelKey: 'data_exit.subject.title' },
  ],
}
