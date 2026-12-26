import React from 'react'

const visibilityIcon = React.createElement(
  'svg',
  { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
  React.createElement('path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z' }),
  React.createElement('circle', { cx: 12, cy: 12, r: 3 }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['access_scopes.visibility.view'],
  pageTitle: 'Record visibility',
  pageTitleKey: 'access_scopes.visibility.title',
  pageGroup: 'Access scopes',
  pageGroupKey: 'settings.sections.access_scopes',
  pageOrder: 3,
  icon: visibilityIcon,
  pageContext: 'settings' as const,
  breadcrumb: [
    { label: 'Access scopes', labelKey: 'settings.sections.access_scopes' },
    { label: 'Record visibility', labelKey: 'access_scopes.visibility.title' },
  ],
}

export default metadata
