import React from 'react'

const calendarSettingsIcon = React.createElement(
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
  React.createElement('rect', { x: 3, y: 4, width: 18, height: 18, rx: 2, ry: 2 }),
  React.createElement('line', { x1: 16, y1: 2, x2: 16, y2: 6 }),
  React.createElement('line', { x1: 8, y1: 2, x2: 8, y2: 6 }),
  React.createElement('line', { x1: 3, y1: 10, x2: 21, y2: 10 }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['calendar_sync.configure'],
  pageTitle: 'Calendar sync',
  pageTitleKey: 'calendar_sync.settings.pageTitle',
  pageGroup: 'Configuration',
  pageGroupKey: 'settings.sections.configuration',
  pageOrder: 65,
  icon: calendarSettingsIcon,
  pageContext: 'settings' as const,
  breadcrumb: [
    { label: 'Settings', labelKey: 'calendar_sync.nav.settings' },
    { label: 'Calendar sync', labelKey: 'calendar_sync.settings.pageTitle' },
  ],
} as const
