import React from 'react'

const fieldsIcon = React.createElement(
  'svg',
  { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
  React.createElement('rect', { x: 3, y: 11, width: 18, height: 11, rx: 2 }),
  React.createElement('path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['access_scopes.fields.view'],
  pageTitle: 'Field access',
  pageTitleKey: 'access_scopes.fieldPolicies.title',
  pageGroup: 'Access scopes',
  pageGroupKey: 'settings.sections.access_scopes',
  pageOrder: 5,
  icon: fieldsIcon,
  pageContext: 'settings' as const,
  breadcrumb: [
    { label: 'Access scopes', labelKey: 'settings.sections.access_scopes' },
    { label: 'Field access', labelKey: 'access_scopes.fieldPolicies.title' },
  ],
}

export default metadata
