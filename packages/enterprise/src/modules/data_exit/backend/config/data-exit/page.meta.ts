import React from 'react'

const dataExitIcon = React.createElement(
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
  React.createElement('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }),
  React.createElement('polyline', { points: '7 10 12 15 17 10' }),
  React.createElement('line', { x1: 12, y1: 15, x2: 12, y2: 3 }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['data_exit.view'],
  pageTitle: 'Data exit',
  pageTitleKey: 'data_exit.title',
  pageGroup: 'Data & compliance',
  pageGroupKey: 'data_exit.settings.section',
  pageOrder: 900,
  icon: dataExitIcon,
  pageContext: 'settings' as const,
  breadcrumb: [{ label: 'Data exit', labelKey: 'data_exit.title' }],
}
