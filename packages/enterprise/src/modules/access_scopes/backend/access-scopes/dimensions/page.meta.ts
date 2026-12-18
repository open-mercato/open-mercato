import React from 'react'

const dimensionsIcon = React.createElement(
  'svg',
  { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
  React.createElement('path', { d: 'M3 6h18' }),
  React.createElement('path', { d: 'M7 12h10' }),
  React.createElement('path', { d: 'M10 18h4' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['access_scopes.dimensions.view'],
  pageTitle: 'Dimensions',
  pageTitleKey: 'access_scopes.dimensions.title',
  pageGroup: 'Access scopes',
  pageGroupKey: 'settings.sections.access_scopes',
  pageOrder: 2,
  icon: dimensionsIcon,
  pageContext: 'settings' as const,
  breadcrumb: [
    { label: 'Access scopes', labelKey: 'settings.sections.access_scopes' },
    { label: 'Dimensions', labelKey: 'access_scopes.dimensions.title' },
  ],
}

export default metadata
