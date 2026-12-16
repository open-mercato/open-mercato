import React from 'react'

const backupsIcon = React.createElement(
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
  React.createElement('path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }),
  React.createElement('path', { d: 'M9 12l2 2 4-4' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['backups.view'],
  visible: (ctx?: { auth?: { canAccessInstallationAdmin?: () => Promise<boolean> } }) =>
    ctx?.auth?.canAccessInstallationAdmin?.() ?? false,
  pageTitle: 'Backups',
  pageTitleKey: 'backups.ui.nav.title',
  pageGroup: 'System',
  pageGroupKey: 'settings.sections.system',
  pageOrder: 5,
  icon: backupsIcon,
  pageContext: 'settings' as const,
  breadcrumb: [
    { label: 'Backups', labelKey: 'backups.ui.nav.title' },
  ],
} as const
