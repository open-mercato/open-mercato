import React from 'react'

const activityIcon = React.createElement(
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
  React.createElement('path', { d: 'M22 12h-4l-3 9L9 3l-3 9H2' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['apm.view'],
  visible: (ctx?: { auth?: { canAccessInstallationAdmin?: () => Promise<boolean> } }) =>
    ctx?.auth?.canAccessInstallationAdmin?.() ?? false,
  pageTitle: 'Performance Monitoring',
  pageTitleKey: 'apm.nav.title',
  pageGroup: 'System',
  pageGroupKey: 'settings.sections.system',
  pageOrder: 6,
  icon: activityIcon,
  pageContext: 'settings' as const,
  breadcrumb: [
    { label: 'Performance Monitoring', labelKey: 'apm.nav.title' },
  ],
} as const
