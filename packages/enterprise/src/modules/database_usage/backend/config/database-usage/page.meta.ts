import React from 'react'

const databaseIcon = React.createElement(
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
  React.createElement('ellipse', { cx: 12, cy: 5, rx: 9, ry: 3 }),
  React.createElement('path', { d: 'M3 5v14a9 3 0 0 0 18 0V5' }),
  React.createElement('path', { d: 'M3 12a9 3 0 0 0 18 0' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['database_usage.view'],
  visible: (ctx?: { auth?: { isSuperAdmin?: boolean; isApiKey?: boolean } }) =>
    Boolean(ctx?.auth?.isSuperAdmin === true && !ctx?.auth?.isApiKey),
  pageTitle: 'Database Usage',
  pageTitleKey: 'database_usage.nav.title',
  pageGroup: 'System',
  pageGroupKey: 'settings.sections.system',
  pageOrder: 4,
  icon: databaseIcon,
  pageContext: 'settings' as const,
  breadcrumb: [
    { label: 'Database Usage', labelKey: 'database_usage.nav.title' },
  ],
} as const
