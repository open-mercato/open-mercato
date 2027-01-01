import React from 'react'

const effectiveAccessIcon = React.createElement(
  'svg',
  { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
  React.createElement('circle', { cx: 11, cy: 11, r: 7 }),
  React.createElement('path', { d: 'm21 21-4.3-4.3' }),
  React.createElement('path', { d: 'm8 11 2 2 4-4' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['access_scopes.effective_access.view'],
  pageTitle: 'Effective access',
  pageTitleKey: 'access_scopes.effectiveAccess.title',
  pageGroup: 'Access scopes',
  pageGroupKey: 'settings.sections.access_scopes',
  pageOrder: 1,
  icon: effectiveAccessIcon,
  pageContext: 'settings' as const,
  breadcrumb: [
    { label: 'Access scopes', labelKey: 'settings.sections.access_scopes' },
    { label: 'Effective access', labelKey: 'access_scopes.effectiveAccess.title' },
  ],
}

export default metadata
