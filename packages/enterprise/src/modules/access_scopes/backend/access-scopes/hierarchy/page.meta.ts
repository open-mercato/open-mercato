import React from 'react'

const hierarchyIcon = React.createElement(
  'svg',
  { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
  React.createElement('rect', { x: 9, y: 2, width: 6, height: 5, rx: 1 }),
  React.createElement('rect', { x: 2, y: 17, width: 6, height: 5, rx: 1 }),
  React.createElement('rect', { x: 16, y: 17, width: 6, height: 5, rx: 1 }),
  React.createElement('path', { d: 'M12 7v5M5 17v-3h14v3' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['access_scopes.hierarchy.view'],
  pageTitle: 'Reporting hierarchy',
  pageTitleKey: 'access_scopes.hierarchy.title',
  pageGroup: 'Access scopes',
  pageGroupKey: 'settings.sections.access_scopes',
  pageOrder: 4,
  icon: hierarchyIcon,
  pageContext: 'settings' as const,
  breadcrumb: [
    { label: 'Access scopes', labelKey: 'settings.sections.access_scopes' },
    { label: 'Reporting hierarchy', labelKey: 'access_scopes.hierarchy.title' },
  ],
}

export default metadata
